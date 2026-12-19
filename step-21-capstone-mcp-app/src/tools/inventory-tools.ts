import { boundedText, pkr } from "../widgets/screen-text";
import { DomainValidationError, DomainNotFoundError } from "../services/authz";
import { present } from "../widgets/presentation";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import type { UserState } from "../do/user-state";
import {
  type ConfirmationGate,
  confirmTextInputField,
  confirmationTokenInputField,
} from "../security/confirmations";
import {
  listCustomersForRole,
  upsertCategory,
  upsertCustomer,
  upsertProduct,
  upsertProductPack,
} from "../services/inventory-service";
import {
  approveEstablishedSupplier,
  upsertSupplier,
} from "../services/purchasing-service";
import {
  getDashboardSummary,
  listStock,
  listSuppliersForRole,
} from "../services/read-service";
import { runTenantReadTool, runTenantWriteTool } from "./runtime";

export interface BusinessToolDeps {
  db: D1Database;
  bindings: TenantDatabaseBindings;
  userStateNamespace: DurableObjectNamespace<UserState> | undefined;
  tenant: TenantContext;
  tokenScopes?: readonly string[];
  confirmationGate: ConfirmationGate;
}

export function registerInventoryTools(server: McpServer, deps: BusinessToolDeps): void {
  // #7 get_dashboard_summary
  server.registerTool(
    "get_dashboard_summary",
    {
      _meta: { ui: {resourceUri:"ui://stockroom/dashboard.html"} },
      title: "Get Morning Dashboard Summary",
      description:
        "Return a role-appropriate operational and financial morning summary (shortages, overdue deliveries, pending approvals, damaged/expired stock, and budget overview for purchasing roles).",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      runTenantReadTool({
        db: deps.db,
        bindings: deps.bindings,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:read"],
        capability: "inventory:read",
        action: "reading dashboard summary",
        fn: async (client, live) => {
          const data = await getDashboardSummary(client, live);
          const text = [
            `Dashboard for ${data.companyName} (${data.role}) on ${data.businessDate}:`,
            `- Active products: ${data.counts.activeProducts} | Shortages: ${data.counts.shortageProducts} | Low stock: ${data.counts.lowStockProducts}`,
            `- Open reservations: ${data.counts.openReservations} | Overdue deliveries: ${data.counts.overdueDeliveries}${data.counts.pendingAdjustments === undefined ? "" : " | Pending adjustments: "+data.counts.pendingAdjustments}`,
          ].join("\n");
          return present("dashboard",live,deps.tokenScopes,{},data,text);
        },
      })
  );

  // #8 list_stock
  server.registerTool(
    "list_stock",
    {
      _meta: { ui: {resourceUri:"ui://stockroom/stock.html"} },
      title: "List Stock Inventory",
      description:
        "Search and filter products, physical/sellable/reserved/available/quarantined/expired stock, packs, storage areas, and batch expiry details.",
      inputSchema: z.strictObject({
        productId:z.string().min(1).max(80).optional(),textCursor:z.number().int().nonnegative().optional(),movementCursor:z.string().max(32).optional(),lotCursor:z.string().max(32).optional(),expiredOnly:z.boolean().optional(),
        search: z.string().max(120).optional().describe("Filter by product name or SKU."),
        lowStockOnly: z.boolean().optional().describe("Only return products at or below reorder minimum."),
        shortageOnly: z.boolean().optional().describe("Only return products with reserved > sellable."),
        expiringWithinDays: z.number().int().min(1).max(365).optional().describe("Only products with lots expiring within N days."),
        quarantinedOnly: z.boolean().optional().describe("Only products with quarantined stock."),
        storageAreaId: z.string().max(80).optional().describe("Filter by storage area ID."),
        categoryId: z.string().max(80).optional().describe("Filter by category ID."),
        limit: z.number().int().min(1).max(50).optional().describe("Page size (1-50, default 25)."),
        cursor: z.string().max(32).optional().describe("Pagination cursor."),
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
        capability: "inventory:read",
        action: "listing stock",
        fn: async (client, live) => {
          const data = await listStock(client, live, args);
          return present("stock",live,deps.tokenScopes,args,data,"");
        },
      })
  );

  // #9 list_customers
  server.registerTool(
    "list_customers",
    {
      title: "List Customers",
      description:
        "List active company customers (name and area). Restricted for warehouse_staff.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      runTenantReadTool({
        db: deps.db,
        bindings: deps.bindings,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:read"],
        capability: "customers:read_summary",
        action: "listing customers",
        fn: async (client, live) => {
          const items = await listCustomersForRole(client, live);
          const text = items
            .map((c) => `- ${"name" in c ? c.name : c.id}${"area" in c && c.area ? ` (${c.area})` : ""} [${c.id}]`)
            .join("\n");
          return {
            text: `Customers (${items.length}):\n${text || "No customers found."}`,
            structuredContent: { items },
          };
        },
      })
  );

  // #10 manage_customer
  server.registerTool(
    "manage_customer",
    {
      title: "Create or Update Customer",
      description: "Create or update a company customer record (name, area, phone).",
      inputSchema: z.strictObject({
        id: z.string().min(1).max(80).optional().describe("Existing customer ID to update, or omit to generate."),
        name: z.string().trim().min(1).max(160).describe("Customer business name."),
        area: z.string().max(120).optional().describe("Delivery area or market."),
        phone: z.string().max(40).optional().describe("Contact phone number."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "customers:write",
        action: "saving customer",
        toolName: "manage_customer",
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          const id = args.id?.trim() || `cust_${crypto.randomUUID()}`;
          const saved = await upsertCustomer(client, live, {
            id,
            name: args.name,
            area: args.area,
            phone: args.phone,
          });
          return {
            text: `Saved customer "${"name" in saved ? saved.name : args.name}" (${saved.id}).`,
            structuredContent: { customer: saved },
          };
        },
      })
  );

  // #11 list_suppliers
  server.registerTool(
    "list_suppliers",
    {
      title: "List Suppliers",
      description:
        "List suppliers, establishment status, lead times, and linked products. Supplier prices are redacted for non-purchasing roles.",
      inputSchema: z.strictObject({
        search: z.string().max(120).optional().describe("Filter by supplier name."),
        establishedOnly: z.boolean().optional().describe("Only return established suppliers."),
        cursor: z.string().max(60).optional(),
        textCursor: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum suppliers to return (1-50)."),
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
        capability: "purchase_orders:read",
        action: "listing suppliers",
        fn: async (client, live) => {
          const data = await listSuppliersForRole(client, live, args);
          const text = boundedText(data.items.flatMap(s=>[
            `${s.name} [${s.supplierId}] ${s.isEstablished?"established":"new"}, default lead ${s.defaultLeadTimeDays} days`,
            ...s.products.map(p=>`${s.supplierId} / ${p.sku} lead ${p.leadTimeDays} days` +
              (typeof p.lastUnitCostPaisa==="number" ? ", last unit cost "+pkr(p.lastUnitCostPaisa) : ""))
          ]),args.textCursor);
          return {
            text: `Suppliers (${data.items.length}):\n${text || "No suppliers found."}${data.nextCursor ? `\nMore results: cursor="${data.nextCursor}".` : ""}`,
            structuredContent: data,
          };
        },
      })
  );

  // #12 manage_product_or_pack
  server.registerTool(
    "manage_product_or_pack",
    {
      title: "Manage Category, Product, Pack, or Storage Area",
      description:
        "Create or update a product category, product (with SKU, base unit, and reorder minimum), product pack conversion, or warehouse storage area.",
      inputSchema: z.strictObject({
        entity: z.enum(["category", "product", "pack", "storage_area"]).describe("Catalog entity to create or update."),
        id: z.string().min(1).max(80).optional().describe("Optional ID for update; generated when omitted."),
        sku: z.string().max(64).optional().describe("Product SKU (required for product)."),
        name: z.string().max(160).optional().describe("Name (required for category, product, storage_area)."),
        categoryId: z.string().max(80).optional().describe("Category ID for product."),
        baseUnit: z.string().max(40).optional().describe("Base unit e.g. bottle, kg, bag (required for product)."),
        reorderMinBaseQty: z.number().int().min(0).optional().describe("Reorder minimum in base units."),
        productId: z.string().max(80).optional().describe("Product ID (required for pack)."),
        packName: z.string().max(60).optional().describe("Pack name e.g. Carton (required for pack)."),
        baseUnitMultiplier: z.number().int().min(1).optional().describe("Base units per pack (required for pack)."),
        description: z.string().max(240).optional().describe("Description for storage area."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "products_packs:write",
        action: `managing ${args.entity}`,
        toolName: "manage_product_or_pack",
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          const id = args.id?.trim() || `${args.entity.slice(0, 3)}_${crypto.randomUUID()}`;
          if (args.entity === "category") {
            if (!args.name?.trim()) throw new DomainValidationError("Category name is required.");
            await upsertCategory(client, live, { id, name: args.name });
            return {
              text: `Saved category "${args.name}" (${id}).`,
              structuredContent: { entity: "category", id, name: args.name },
            };
          }
          if (args.entity === "product") {
            const sku = args.sku?.trim();
            const name = args.name?.trim();
            const baseUnit = args.baseUnit?.trim();
            const categoryId = args.categoryId?.trim();
            if (!sku || !name || !baseUnit || !categoryId) {
              throw new DomainValidationError("sku, name, baseUnit, and categoryId are required for product.");
            }
            await upsertProduct(client, live, {
              id,
              sku,
              name,
              categoryId,
              baseUnit,
              reorderMinBaseQty: args.reorderMinBaseQty ?? 0,
            });
            return {
              text: `Saved product "${name}" (${sku}, id=${id}).`,
              structuredContent: { entity: "product", id, sku, name },
            };
          }
          if (args.entity === "pack") {
            const productId = args.productId?.trim();
            const packName = args.packName?.trim();
            const mult = args.baseUnitMultiplier;
            if (!productId || !packName || !mult) {
              throw new DomainValidationError("productId, packName, and baseUnitMultiplier are required for pack.");
            }
            await upsertProductPack(client, live, {
              id,
              productId,
              packName,
              baseUnitMultiplier: mult,
            });
            return {
              text: `Saved pack "${packName}" (1 = ${mult} base units) for product ${productId}.`,
              structuredContent: {
                entity: "pack",
                id,
                productId,
                packName,
                baseUnitMultiplier: mult,
              },
            };
          }
          if (!args.name?.trim()) throw new DomainValidationError("Storage area name is required.");
          await client.query(
            `INSERT INTO public.storage_areas (org_id, id, name, description)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (org_id, id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description`,
            [live.orgId, id, args.name.trim(), args.description?.trim() ?? ""]
          );
          return {
            text: `Saved storage area "${args.name}" (${id}).`,
            structuredContent: { entity: "storage_area", id, name: args.name },
          };
        },
      })
  );

  // #13 manage_supplier
  server.registerTool(
    "manage_supplier",
    {
      title: "Manage Supplier & Establishment Status",
      description:
        "Create or update a supplier, link a product to a supplier with lead time, or promote/demote a supplier's established status (owner only, requires confirmation).",
      inputSchema: z.strictObject({
        action: z.enum(["upsert", "link_product", "set_established"]).describe("Supplier operation to perform."),
        supplierId: z.string().max(80).optional().describe("Supplier ID (required for link_product and set_established)."),
        name: z.string().max(160).optional().describe("Supplier name (required for upsert)."),
        contactName: z.string().max(120).optional().describe("Contact person name."),
        phone: z.string().max(40).optional().describe("Contact phone number."),
        defaultLeadTimeDays: z.number().int().min(0).max(365).optional().describe("Default delivery lead time in days."),
        productId: z.string().max(80).optional().describe("Product ID (required for link_product)."),
        leadTimeDays: z.number().int().min(0).max(365).optional().describe("Product-specific supplier lead time in days."),
        isPreferred: z.boolean().optional().describe("Whether this supplier is preferred for the product."),
        isEstablished: z.boolean().optional().describe("Target established status (required for set_established)."),
        reason: z.string().max(400).optional().describe("Reason for establishing/demoting supplier."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      if (args.action === "set_established") {
        const sid = args.supplierId?.trim() ?? "";
        return runTenantWriteTool({
          db: deps.db,
          bindings: deps.bindings,
          userStateNamespace: deps.userStateNamespace,
          tenant: deps.tenant,
          tokenScopes: deps.tokenScopes,
          requiredScopes: ["tools:write", "tools:admin"],
          capability: "suppliers:establish",
          action: "updating supplier established status",
          toolName: "manage_supplier",
          confirmationGate: deps.confirmationGate,
          ctx,
          confirmation: {
            semanticArgs: { action: args.action, supplierId: sid, isEstablished: args.isEstablished, reason: args.reason },
            confirmationToken: args.confirmationToken,
            confirmText: args.confirmText,
            review: async (client,live) => {
              if (!sid || args.isEstablished === undefined) throw new DomainValidationError("supplierId and isEstablished are required.");
              const {rows} = await client.query("SELECT name,version FROM public.suppliers WHERE org_id=$1 AND id=$2 FOR UPDATE",[live.orgId,sid]);
              if (!rows[0]) throw new DomainNotFoundError("Supplier not found.");
              return `${rows[0].name}, v${rows[0].version}`;
            },
            expectedWord: "CONFIRM",
            summary: `Company "${deps.tenant.companyName}": set supplier ${sid} established=${String(args.isEstablished)}. Reason: ${args.reason ?? "n/a"}.`,
          },
          operationArgs: args,
          idempotencyKey: args.idempotencyKey,
          fn: async (client, live) => {
            const res = await approveEstablishedSupplier(client, live, {
              supplierId: sid,
              isEstablished: args.isEstablished ?? true,
              reason: args.reason ?? "Owner decision",
            });
            return {
              text: `Supplier ${res.id} established status set to ${res.isEstablished}.`,
              structuredContent: res,
            };
          },
        });
      }

      return runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "suppliers:write",
        action: "saving supplier",
        toolName: "manage_supplier",
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          if (args.action === "link_product") {
            if (!args.supplierId?.trim() || !args.productId?.trim()) {
              throw new DomainValidationError("supplierId and productId are required for link_product.");
            }
            const linked = await client.query(
              `INSERT INTO public.product_suppliers (org_id, product_id, supplier_id, lead_time_days)
               SELECT $1, p.id, s.id, COALESCE($4,s.default_lead_time_days)
               FROM public.products p JOIN public.suppliers s ON p.org_id=s.org_id
               WHERE p.org_id=$1 AND p.id=$2 AND s.id=$3 AND s.is_active
               ON CONFLICT (org_id, product_id, supplier_id) DO UPDATE SET
                 lead_time_days = EXCLUDED.lead_time_days`,
              [
                live.orgId,
                args.productId.trim(),
                args.supplierId.trim(),
                args.leadTimeDays ?? null,
              ]
            );
            if (!linked.rowCount) throw new DomainNotFoundError("Product or active supplier not found.");
            return {
              text: `Linked product ${args.productId} to supplier ${args.supplierId}.`,
              structuredContent: {
                action: "link_product",
                supplierId: args.supplierId,
                productId: args.productId,
              },
            };
          }

          if (!args.name?.trim()) throw new DomainValidationError("Supplier name is required.");
          const id = args.supplierId?.trim() || `sup_${crypto.randomUUID()}`;
          const saved = await upsertSupplier(client, live, {
            id,
            name: args.name,
            notes: args.contactName,
            phone: args.phone,
            defaultLeadTimeDays: args.defaultLeadTimeDays,
          });
          return {
            text: `Saved supplier "${saved.name}" (${saved.id}).`,
            structuredContent: { supplier: saved },
          };
        },
      });
    }
  );
}
