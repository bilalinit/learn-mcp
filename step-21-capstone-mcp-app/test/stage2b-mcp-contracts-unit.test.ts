import { AUDITED_TOOLS } from "../src/security/audit";
import { redactConfidentialPricing, roleHasCapability } from "../src/auth/permissions";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import evalPrompts from "../evals/prompts.json";
import type { TenantContext } from "../src/auth/tenant";
import type { TenantDatabaseBindings } from "../src/db/router";
import { createConfirmationGate } from "../src/security/confirmations";
import { exportCompanyData, listReservationsForRole, sanitizeCsvCell } from "../src/services/read-service";
import { registerAdjustmentTools } from "../src/tools/adjustment-tools";
import { registerCompanyOpsTools } from "../src/tools/company-ops-tools";
import { registerInventoryTools, type BusinessToolDeps } from "../src/tools/inventory-tools";
import { registerPurchasingTools } from "../src/tools/purchasing-tools";
import { registerWarehouseTools } from "../src/tools/warehouse-tools";
import { STAGE_3_WIDGET_CONTRACTS } from "../src/widgets/contracts";
import { poWorkflowInstanceId } from "../src/workflows/po-reconciler";

const CANONICAL_27_BUSINESS_TOOLS = [
  "get_dashboard_summary",
  "list_stock",
  "list_customers",
  "manage_customer",
  "list_suppliers",
  "manage_product_or_pack",
  "manage_supplier",
  "list_reservations",
  "reserve_stock",
  "cancel_reservation",
  "record_dispatch",
  "quarantine_or_dispose_stock",
  "open_purchasing_workspace",
  "list_or_get_purchase_orders",
  "create_purchase_order",
  "edit_purchase_order",
  "decide_purchase_order",
  "record_receipt",
  "propose_price_revision",
  "decide_price_revision",
  "list_stock_adjustments",
  "request_stock_adjustment",
  "decide_stock_adjustment",
  "manage_purchasing_policy",
  "import_opening_inventory",
  "list_audit_and_events",
  "export_company_data",
] as const;

describe("Step 21 Stage 2B MCP Tool Inventory, Contracts, Evals & Security Unit Checks", () => {
  it("registers all 27 business tools with no obsolete sales/billing or list_recent_events tools", () => {
    const server = new McpServer({ name: "Test", version: "1.0.0" });
    const dummyTenant: TenantContext = {
      orgId: "org_1",
      userId: "usr_1",
      authRole: "owner",
      businessRole: "owner",
      tier: "shared",
      dbBindingName: "HYPERDRIVE",
      requestId: "req_1",
      userName: "Owner",
      companyName: "Test Co",
    };
    const deps: BusinessToolDeps = {
      db: {} as D1Database,
      bindings: {} as TenantDatabaseBindings,
      userStateNamespace: undefined,
      tenant: dummyTenant,
      confirmationGate: createConfirmationGate("0123456789abcdef0123456789abcdef", dummyTenant),
    };

    registerInventoryTools(server, deps);
    registerWarehouseTools(server, deps);
    registerPurchasingTools(server, deps);
    registerAdjustmentTools(server, deps);
    registerCompanyOpsTools(server, deps);

    const registered = (server as unknown as { _registeredTools?: Record<string, unknown> })
      ._registeredTools;
    const names = registered ? Object.keys(registered) : [];
    for (const expected of CANONICAL_27_BUSINESS_TOOLS) {
      expect(names).toContain(expected);
    }
    expect(names).toHaveLength(27);
    expect(AUDITED_TOOLS).toEqual(expect.arrayContaining(names));
    expect((registered?.quarantine_or_dispose_stock as {description:string}).description).toContain("(owner only,");
    expect(roleHasCapability("warehouse_supervisor","quarantine:dispose")).toBe(false);
    expect(roleHasCapability("owner","quarantine:dispose")).toBe(true);
    expect(names).not.toContain("list_recent_events");
    expect(names).not.toContain("create_sales_order");
    expect(names).not.toContain("get_billing_status");
  });

  it("neutralizes spreadsheet formula injection in CSV export cells", () => {
    expect(sanitizeCsvCell("=CMD('calc')")).toBe("'=CMD('calc')");
    expect(sanitizeCsvCell("+SUM(A1:A2)")).toBe("'+SUM(A1:A2)");
    expect(sanitizeCsvCell("-1+1")).toBe("'-1+1");
    expect(sanitizeCsvCell("@HYPERLINK(\"http://evil\")")).toBe("\"'@HYPERLINK(\"\"http://evil\"\")\"");
    expect(sanitizeCsvCell("Normal Oil 5L")).toBe("Normal Oil 5L");
  });

  it("produces valid deterministic Workflow instance IDs <= 100 chars", () => {
    const id = poWorkflowInstanceId("org:123", "po/456");
    expect(id).toMatch(/^[a-zA-Z0-9_-]{1,100}$/);
    const longId = poWorkflowInstanceId("o".repeat(80), "p".repeat(80));
    expect(longId.length).toBeLessThanOrEqual(100);
  });

  it("validates Stage 3 widget contracts and multi-client evals/prompts.json inventory", () => {
    expect(Object.keys(STAGE_3_WIDGET_CONTRACTS)).toEqual([
      "stock_table",
      "purchasing_workspace",
      "purchase_order_details",
      "morning_dashboard",
    ]);
    expect(evalPrompts.prompts.length).toBeGreaterThanOrEqual(25);
    expect(new Set(evalPrompts.prompts.map(p=>p.id)).size).toBe(evalPrompts.prompts.length);
    for(const p of evalPrompts.prompts){
      expect(p.actual).toEqual({claudeWeb:"pending",claudeDesktop:"pending",chatgpt:"pending"});
      expect(p.expectedTools.length).toBeGreaterThan(0);
      expect(p.passCriteria).toBeTruthy();
    }
    const roles = new Set(evalPrompts.prompts.map((p) => p.role));
    expect(roles).toEqual(
      new Set([
        "owner",
        "warehouse_supervisor",
        "warehouse_staff",
        "purchasing_officer",
        "administrator",
      ])
    );
  });
});

import { publishEventSeqs } from "../src/events/outbox-publisher";
import { assertTokenScopes } from "../src/security/scopes";

it("returns the exact successful queue IDs after a non-prefix failure", async () => {
  const queue = {send: async (msg: {eventSeq:number}) => {
    if (msg.eventSeq === 1) throw new Error("synthetic queue outage");
  }} as unknown as Queue;
  const tenant = {orgId:"org_a", userId:"usr_a", requestId:"req_a"} as TenantContext;
  expect(await publishEventSeqs(queue,tenant,[1,2])).toEqual([2]);
  expect(await publishEventSeqs(queue,tenant,[1])).toEqual([]);
});

it("fails closed on missing or insufficient scopes and disambiguates tenant IDs", () => {
  for (const scopes of [undefined,[],["tools:read"]]) {
    expect(() => assertTokenScopes(scopes,["tools:write"],"mutation")).toThrow();
  }
  expect(poWorkflowInstanceId("a-b","c")).not.toBe(poWorkflowInstanceId("a","b-c"));
});

it("requires reservation read access before fetching details or exporting CSV", async () => {
  const db = {query: () => { throw Error("database reached"); }} as unknown as import("pg").Client;
  const admin = {businessRole:"administrator",companyName:"Demo"} as TenantContext;
  const buyer = {...admin,businessRole:"purchasing_officer"} as TenantContext;
  for (const actor of [admin,buyer]) {
    await expect(listReservationsForRole(db,actor)).rejects.toThrow("reservations:read");
  }
  await expect(exportCompanyData(db,admin,{entity:"reservations",format:"csv"})).rejects.toThrow("reservations:read");
});

it("fails closed when the pricing projection exceeds its nesting limit", () => {
  let record: Record<string,unknown> = {totalPaisa:123456};
  for (let i=0; i<20; i++) record = {rows:[record]};
  expect(JSON.stringify(redactConfidentialPricing(record,{businessRole:"warehouse_staff"}))).not.toContain("123456");
  expect(redactConfidentialPricing(record,{businessRole:"owner"})).toEqual(record);
});

import { parseOpeningInventoryCsv, EXPECTED_OPENING_CSV_HEADERS } from "../src/services/opening-import-service";
import { isValidPresentOrigin } from "../src/auth/guard";

const header = EXPECTED_OPENING_CSV_HEADERS.join(",");
const record = 'SKU,Box,1,"Mills, Inc",b,,,';
it.each(["\n","\r\n"])("parses logical CSV records with %j boundaries", async eol=>{
  const result = await parseOpeningInventoryCsv([header,record+'"first'+eol+'""quoted"""'," ",record+"  ","short",record+"valid"].join(eol));
  expect(result.validRows[0]).toMatchObject({rowNumber:2,supplierName:"Mills, Inc",reason:"first"+eol+'"quoted"'});
  expect(result.invalidRows.map(r=>r.rowNumber)).toEqual([5,6]);
  expect(result.validRows[1]?.rowNumber).toBe(7);
});
it.each(['"open','ab"c','"closed"junk'])("rejects unsafe CSV structure %s before importing",async reason=>{
  await expect(parseOpeningInventoryCsv([header,record+reason,record+"valid"].join("\n"))).rejects.toThrow(/row 2/);
});
it("bounds opening records and UTF-8 bytes",async()=>{
  const csv = header+"\n"+record;
  expect((await parseOpeningInventoryCsv(csv+"x".repeat(65536-csv.length))).totalRows).toBe(1);
  await expect(parseOpeningInventoryCsv(csv+"x".repeat(65535-csv.length)+"é")).rejects.toThrow(/64 KiB/);
  const rows = [header,...Array(100).fill(record+"ok")].join("\n");
  expect((await parseOpeningInventoryCsv(rows)).totalRows).toBe(100);
  await expect(parseOpeningInventoryCsv(rows+"\n"+record+"ok")).rejects.toThrow(/100/);
});
it("accepts native clients and serialized browser origins only",()=>{
  for (const origin of [undefined,"https://claude.ai","https://chatgpt.com","http://localhost:5173","null","","https://user@example.org","https://example.org/path","https://a.test https://b.test"]) {
    const request = new Request("https://example.org/mcp",{method:"OPTIONS",headers:origin===undefined?{}:{origin}});
    expect(isValidPresentOrigin(request)).toBe([undefined,"https://claude.ai","https://chatgpt.com","http://localhost:5173"].includes(origin));
  }
});

import { type Capability } from "../src/auth/permissions";
import { MCP_ALLOW_METHODS, preflightResponse } from "../src/auth/guard";
it("does not grant browser credential sharing on preflight",()=>{
  const response = preflightResponse(MCP_ALLOW_METHODS);
  expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  expect(response.headers.get("Access-Control-Allow-Headers")).toMatch(/Authorization, DPoP/);
});
it("preserves role boundaries for stock, commercial data, audit, exports and members",()=>{
  const sensitive: Capability[] = ["supplier_prices:read","budgets:read","receipts:write","dispatches:write",
    "reservations:read","adjustments:request","purchase_orders:approve_exception","company_data:export",
    "members:manage_staff","members:manage_privileged"];
  const expected = {
    owner:sensitive,
    warehouse_staff:["receipts:write","dispatches:write","reservations:read"],
    warehouse_supervisor:["receipts:write","dispatches:write","reservations:read","adjustments:request"],
    purchasing_officer:["supplier_prices:read","budgets:read"],
    administrator:["adjustments:request","company_data:export","members:manage_staff"],
  };
  for (const role of Object.keys(expected) as Array<keyof typeof expected>) {
    expect(sensitive.filter(c=>roleHasCapability(role,c))).toEqual(expected[role]);
    expect(roleHasCapability(role,"inventory:read")).toBe(true);
    expect(roleHasCapability(role,"audit_events:read")).toBe(true);
  }
});

describe("projected export serialization", () => {
  const owner = {businessRole:"owner",orgId:"test_exports"} as TenantContext;
  const dbWith = (rows:unknown[]) => ({
    query: async () => ({rows}),
  }) as unknown as import("pg").Client;

  it.each(["json","csv"] as const)("limits %s on complete UTF-8 rows", async format => {
    const rows = [1,2,3].map(i => ({
      id:String(i),name:"米".repeat(150000),area:"",phone:"",is_active:false,
    }));
    const result = await exportCompanyData(dbWith(rows),owner,{entity:"customers",format});
    expect(result).toMatchObject({rowCount:2,truncated:true});
    const output = result.format === "csv" ? result.csv : JSON.stringify(result.records);
    expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(1024*1024);
    if (result.format === "csv") expect(result.csv.split("\n")).toHaveLength(3);
    else expect(result.records).toHaveLength(2);
  });

  it("keeps absent nested fields empty and neutralizes spreadsheet prefixes", async () => {
    const db = dbWith([{id:"r",order_ref:"@order",product_id:"p",sku:"x",product_name:"Stock",
      status:"open",requested_base_qty:5,fulfilled_base_qty:0,cancelled_base_qty:0,version:1,
      created_at:"2026-12-16",customer_id:"c",customer_name:"  =formula",customer_active:false}]);
    const result = await exportCompanyData(db,owner,{entity:"reservations",format:"csv"});
    expect(result.csv?.split("\n")[1]).toBe("r,'@order,p,x,Stock,open,5,0,5,1,2026-12-16,c,'  =formula,,false,");
    expect(result.rowCount).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it("quotes arrays and objects as a single JSON cell",()=>{
    expect(sanitizeCsvCell(["one","two"])).toBe('"[""one"",""two""]"');
    expect(sanitizeCsvCell({area:"A,B"})).toBe('"{""area"":""A,B""}"');
    expect(sanitizeCsvCell(null)).toBe("");
  });
});
