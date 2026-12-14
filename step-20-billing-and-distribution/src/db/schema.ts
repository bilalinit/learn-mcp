import type { Client } from "pg";
import { z } from "zod";
import { ClientSafeDatabaseError } from "./client";

export const NORMALIZED_TABLE_NAMES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
] as const;

export const STAGING_TABLE_NAME = "staging.flat_sales" as const;

export const DESCRIBABLE_TABLES = [
  ...NORMALIZED_TABLE_NAMES,
  STAGING_TABLE_NAME,
] as const;

export type DescribableTable = (typeof DESCRIBABLE_TABLES)[number];

export type PgConstraintKind =
  | "primary_key"
  | "foreign_key"
  | "unique"
  | "check";

export const schemaColumnSchema = z.object({
  name: z.string().describe("PostgreSQL column name."),
  dataType: z.string().describe("Formatted PostgreSQL column data type."),
  nullable: z.boolean().describe("Whether NULL values are permitted."),
  defaultValue: z
    .string()
    .optional()
    .describe("PostgreSQL default expression when defined."),
  position: z.number().int().min(1).describe("1-based column ordinal position."),
});

export const schemaConstraintSchema = z.object({
  name: z.string().describe("PostgreSQL constraint name."),
  type: z
    .enum(["primary_key", "foreign_key", "unique", "check"])
    .describe("Constraint category from pg_constraint.contype."),
  definition: z
    .string()
    .describe("SQL constraint definition returned by pg_get_constraintdef."),
});

export const schemaTableSchema = z.object({
  table: z.enum(DESCRIBABLE_TABLES),
  schema: z.enum(["public", "staging"]),
  fullName: z.string().describe("Schema-qualified table name."),
  normalFormRole: z.string().describe("Role of this table across 1NF/2NF/3NF."),
  designNotes: z
    .string()
    .describe("Key structure, tenant isolation, and intentional copy rationale."),
  columns: z.array(schemaColumnSchema),
  constraints: z.array(schemaConstraintSchema),
});

export type SchemaColumnInfo = z.infer<typeof schemaColumnSchema>;
export type SchemaConstraintInfo = z.infer<typeof schemaConstraintSchema>;
export type SchemaTableInfo = z.infer<typeof schemaTableSchema>;

export type InspectSchemaResult =
  | {
      ok: true;
      includeStaging: boolean;
      tables: SchemaTableInfo[];
    }
  | {
      ok: false;
      message: string;
    };

interface TableDescriptor {
  key: DescribableTable;
  schema: "public" | "staging";
  pgName: string;
  normalFormRole: string;
  designNotes: string;
}

const TABLE_WHITELIST: readonly TableDescriptor[] = [
  {
    key: "categories",
    schema: "public",
    pgName: "categories",
    normalFormRole: "3NF category lookup entity (Migration 0004)",
    designNotes:
      "Stores each product category name and tax_rate once per company so category updates happen in one row without drift. Composite PRIMARY KEY (org_id, category_id) and UNIQUE (org_id, name) isolate every company's catalog at the database layer.",
  },
  {
    key: "customers",
    schema: "public",
    pgName: "customers",
    normalFormRole: "3NF customer lookup entity (Migration 0004)",
    designNotes:
      "Extracts customer name, unique email, and canonical city out of orders into one authoritative row per company (eliminating update anomalies such as Karachi Foods appearing in two cities). Keyed by composite PRIMARY KEY (org_id, customer_id) and UNIQUE (org_id, email).",
  },
  {
    key: "products",
    schema: "public",
    pgName: "products",
    normalFormRole: "2NF entity completed to 3NF (Migrations 0003-0004)",
    designNotes:
      "Holds each SKU's canonical name, active flag, category_id, and current catalog_price once per company. Supports adding unpurchased products with zero orders (solving the insert anomaly, e.g. SKU-999). Composite PRIMARY KEY (org_id, product_id), UNIQUE (org_id, sku), and FOREIGN KEY (org_id, category_id) ON DELETE RESTRICT enforce tenant boundaries.",
  },
  {
    key: "orders",
    schema: "public",
    pgName: "orders",
    normalFormRole: "2NF header entity completed to 3NF (Migrations 0003-0004)",
    designNotes:
      "Stores order header attributes (order_date, validated status, customer_id) keyed by composite PRIMARY KEY (org_id, order_id). Enforces FOREIGN KEY (org_id, customer_id) ON DELETE RESTRICT so PostgreSQL blocks cross-company references and prevents deleting customers that have orders.",
  },
  {
    key: "order_items",
    schema: "public",
    pgName: "order_items",
    normalFormRole: "1NF/2NF/3NF atomic order line table (Migration 0003)",
    designNotes:
      "Stores one atomic SKU per row under composite PRIMARY KEY (org_id, order_id, line_number), with composite FOREIGN KEYs to orders (ON DELETE CASCADE) and products (ON DELETE RESTRICT). Keeps unit_price copied on purpose even though catalog_price lives on products, so historical invoices preserve the sale-time price paid when catalog prices change.",
  },
  {
    key: "staging.flat_sales",
    schema: "staging",
    pgName: "flat_sales",
    normalFormRole: "Unnormalized pre-1NF flat import table (Migration 0001)",
    designNotes:
      "Original flat spreadsheet retained only for compare_designs comparisons. Repeats customer and product facts on every row and packs comma-separated product lists into single cells, creating update, insert (missing unpurchased SKU-999), and delete anomalies.",
  },
] as const;

const BY_TABLE_KEY = new Map<DescribableTable, TableDescriptor>(
  TABLE_WHITELIST.map((entry) => [entry.key, entry])
);

function mapConstraintType(contype: string): PgConstraintKind {
  switch (contype) {
    case "p":
      return "primary_key";
    case "f":
      return "foreign_key";
    case "u":
      return "unique";
    case "c":
      return "check";
    default:
      throw new Error(`Unexpected PostgreSQL constraint type: ${contype}`);
  }
}

interface CatalogColumnRow {
  table_schema: "public" | "staging";
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: boolean;
  column_default: string | null;
  ordinal_position: number | string;
}

interface CatalogConstraintRow {
  table_schema: "public" | "staging";
  table_name: string;
  constraint_name: string;
  constraint_type: string;
  definition: string;
}

/**
 * Inspect live PostgreSQL catalog metadata (`pg_catalog`) strictly restricted to
 * Stockroom's whitelisted sales tables, paired with normalization annotations.
 */
export async function inspectSalesSchema(
  client: Client,
  options: {
    tableName?: DescribableTable;
    includeStaging: boolean;
  }
): Promise<InspectSchemaResult> {
  if (options.tableName === STAGING_TABLE_NAME && !options.includeStaging) {
    return {
      ok: false,
      message:
        'staging.flat_sales is hidden unless includeStaging is true. Pass includeStaging: true (optionally with tableName: "staging.flat_sales") to inspect the unnormalized flat staging table.',
    };
  }

  const selectedDescriptors: TableDescriptor[] = options.tableName
    ? [BY_TABLE_KEY.get(options.tableName)!]
    : TABLE_WHITELIST.filter(
        (entry) => entry.schema === "public" || options.includeStaging
      );

  const publicNames = selectedDescriptors
    .filter((entry) => entry.schema === "public")
    .map((entry) => entry.pgName);
  const stagingNames = selectedDescriptors
    .filter((entry) => entry.schema === "staging")
    .map((entry) => entry.pgName);
  const queryStaging = stagingNames.length > 0;

  const columnResult = await client.query<CatalogColumnRow>(
    `SELECT
       n.nspname::text AS table_schema,
       c.relname::text AS table_name,
       a.attname::text AS column_name,
       pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
       (NOT a.attnotnull) AS is_nullable,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS column_default,
       a.attnum AS ordinal_position
     FROM pg_catalog.pg_attribute AS a
     JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     LEFT JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0
       AND NOT a.attisdropped
       AND c.relkind IN ('r', 'p')
       AND (
         (n.nspname = 'public' AND c.relname = ANY($1::text[]))
         OR ($2::boolean AND n.nspname = 'staging' AND c.relname = ANY($3::text[]))
       )
     ORDER BY n.nspname ASC, c.relname ASC, a.attnum ASC`,
    [publicNames, queryStaging, stagingNames]
  );

  const constraintResult = await client.query<CatalogConstraintRow>(
    `SELECT
       n.nspname::text AS table_schema,
       c.relname::text AS table_name,
       con.conname::text AS constraint_name,
       con.contype::text AS constraint_type,
       pg_catalog.pg_get_constraintdef(con.oid, true) AS definition
     FROM pg_catalog.pg_constraint AS con
     JOIN pg_catalog.pg_class AS c ON c.oid = con.conrelid
     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE con.contype IN ('p', 'u', 'f', 'c')
       AND (
         (n.nspname = 'public' AND c.relname = ANY($1::text[]))
         OR ($2::boolean AND n.nspname = 'staging' AND c.relname = ANY($3::text[]))
       )
     ORDER BY
       n.nspname ASC,
       c.relname ASC,
       CASE con.contype
         WHEN 'p' THEN 1
         WHEN 'f' THEN 2
         WHEN 'u' THEN 3
         WHEN 'c' THEN 4
         ELSE 5
       END,
       con.conname ASC`,
    [publicNames, queryStaging, stagingNames]
  );

  const columnsByFullName = new Map<string, SchemaColumnInfo[]>();
  for (const row of columnResult.rows) {
    const fullName = `${row.table_schema}.${row.table_name}`;
    const position = Number(row.ordinal_position);
    if (!Number.isFinite(position)) {
      throw new Error(`Invalid ordinal_position returned for ${fullName}.${row.column_name}`);
    }
    const list = columnsByFullName.get(fullName) ?? [];
    list.push({
      name: row.column_name,
      dataType: row.data_type,
      nullable: row.is_nullable,
      ...(row.column_default !== null ? { defaultValue: row.column_default } : {}),
      position,
    });
    columnsByFullName.set(fullName, list);
  }

  const constraintsByFullName = new Map<string, SchemaConstraintInfo[]>();
  for (const row of constraintResult.rows) {
    const fullName = `${row.table_schema}.${row.table_name}`;
    const list = constraintsByFullName.get(fullName) ?? [];
    list.push({
      name: row.constraint_name,
      type: mapConstraintType(row.constraint_type),
      definition: row.definition,
    });
    constraintsByFullName.set(fullName, list);
  }

  const tables: SchemaTableInfo[] = selectedDescriptors.map((desc) => {
    const fullName = `${desc.schema}.${desc.pgName}`;
    const columns = columnsByFullName.get(fullName) ?? [];
    if (columns.length === 0) {
      throw new ClientSafeDatabaseError(
        `Whitelisted table ${fullName} was not found in PostgreSQL catalogs. Run database migrations first.`
      );
    }
    return {
      table: desc.key,
      schema: desc.schema,
      fullName,
      normalFormRole: desc.normalFormRole,
      designNotes: desc.designNotes,
      columns,
      constraints: constraintsByFullName.get(fullName) ?? [],
    };
  });

  return {
    ok: true,
    includeStaging: options.includeStaging,
    tables,
  };
}
