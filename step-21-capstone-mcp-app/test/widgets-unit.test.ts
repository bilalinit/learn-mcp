import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { expect, it } from "vitest";
import { registerWidgetResources, WIDGET_RESOURCES } from "../src/widgets/resources";
import { registerInventoryTools } from "../src/tools/inventory-tools";
import { registerPurchasingTools } from "../src/tools/purchasing-tools";
import { screenText, pkr } from "../src/widgets/screen-text";
import { formatListRecentEventsText } from "../src/tools/list-recent-events";
import { present } from "../src/widgets/presentation";
import { BUSINESS_ROLES, type TenantContext } from "../src/auth/tenant";
import { createConfirmationGate } from "../src/security/confirmations";
import { viewKey } from "../src/tools/runtime";
import { projectPurchasingRecordForRole } from "../src/services/authz";

const tenant: TenantContext = {
  orgId: "alpha",
  userId: "user",
  authRole: "owner",
  businessRole: "owner",
  tier: "shared",
  dbBindingName: "HYPERDRIVE",
  requestId: "r",
  companyName: "Alpha",
  userName: "Test",
};
it("discovers four scoped HTML resources, associated tools and inline bundles", async () => {
  const server = new McpServer({ name: "test", version: "1" });
  const deps = {
    db: {} as D1Database,
    bindings: {},
    tenant,
    userStateNamespace: undefined,
    confirmationGate: createConfirmationGate("0123456789abcdef0123456789abcdef", tenant),
  };
  registerInventoryTools(server, deps);
  registerPurchasingTools(server, deps);
  const scopes: string[] = [];
  registerWidgetResources(server, scopes);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const send = b.send.bind(b);
  b.send = (msg, options) =>
    send(msg, { ...options, authInfo: { scopes, clientId: "synthetic", token: "synthetic" } });
  await server.connect(a);
  await client.connect(b);
  try {
    const { tools } = await client.listTools();
    const { resources } = await client.listResources();
    expect(resources).toHaveLength(4);
    await expect(client.readResource({ uri: WIDGET_RESOURCES[0].uri })).rejects.toThrow();
    scopes.push("tools:read");
    for (const w of WIDGET_RESOURCES) {
      const { contents } = await client.readResource({ uri: w.uri });
      expect(contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(contents[0]?._meta?.ui).toEqual({ csp: { connectDomains: [], resourceDomains: [] } });
      expect("text" in contents[0] && contents[0].text === w.html).toBe(true);
      expect(tools.find((t) => t.name === w.name)?._meta?.ui).toMatchObject({ resourceUri: w.uri });
      expect(resources.find((r) => r.uri === w.uri)?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(w.html).toContain("<script");
      expect(w.html).not.toContain("window.openai");
    }
  } finally {
    await client.close();
    await server.close();
  }
});
it("binds views to company, actor and business role", async () => {
  const keys = await Promise.all(
    [
      tenant,
      { ...tenant, userId: "b" },
      { ...tenant, orgId: "b" },
      { ...tenant, businessRole: "warehouse_staff" as const },
    ].map(viewKey),
  );
  expect(new Set(keys).size).toBe(4);
});
it.each(BUSINESS_ROLES)("projects financials and permitted actions for %s", async (businessRole) => {
  const live = { ...tenant, businessRole };
  const financial = ["owner", "purchasing_officer"].includes(businessRole);
  const item = projectPurchasingRecordForRole(
    {
      purchaseOrderId: "PO",
      supplierId: "s",
      supplierName: "<img>",
      status: "draft",
      supplierEstablished: false,
      expectedDeliveryDate: null,
      requiresOwnerApproval: false,
      approvalReason: "",
      version: 1,
      totalPaisa: 123,
    },
    live,
  );
  const response = await present(
    "orders",
    live,
    ["tools:write", "tools:admin", "tools:destructive"],
    {},
    { items: [item], businessDate: "2026-12-15", totalCount: 1, nextCursor: null },
    "Review order",
  );
  expect(JSON.stringify(response).includes("totalPaisa")).toBe(financial);
  const m = response.structuredContent.meta;
  expect(m.redactedFinancials).toBe(!financial);
  expect(m.actions.includes("create")).toBe(financial);
  expect(m.actions.includes("review")).toBe(businessRole === "owner");
  expect(m.actions.includes("receive")).toBe(
    ["owner", "warehouse_staff", "warehouse_supervisor"].includes(businessRole),
  );
  const read = await present("orders", live, ["tools:read"], {}, response.structuredContent, "");
  expect(read.structuredContent.meta.actions).toEqual([]);
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { money, paisa, Dashboard, Budget } from "../widgets/src/ui";
import { Orders } from "../widgets/src/Orders";
import { Inventory } from "../widgets/src/Inventory";
import { Purchasing } from "../widgets/src/Purchasing";
import { screenSchema } from "../src/widgets/contracts";

const meta = {
  contextKey: "synthetic",
  role: "warehouse_staff",
  companyName: "Test",
  actions: ["receive"],
  filters: {},
  uiState: "ready",
  redactedFinancials: true,
};
const page = { meta, businessDate: "2026-12-15", totalCount: 0, nextCursor: null };
const budget = {
  budgetLimitPaisa: 0,
  spentPaisa: 200,
  committedPaisa: 100,
  remainingPaisa: -300,
  routinePoLimitPaisa: 99,
};
const go = () => {};
it("converts decimal costs without floating point multiplication and bounds budget progress", () => {
  expect(paisa("19.99") * 12).toBe(23988);
  expect(money(23988)).toBe("PKR 239.88");
  expect(paisa("1.005")).toBeNaN();
  const html = renderToStaticMarkup(createElement(Budget, { month: "2026-12", b: budget }));
  expect(html).toContain("PKR 3.00 over");
  expect(html).not.toMatch(/Infinity|NaN/);
});
it("renders the complete dashboard total with empty previews", () => {
  const d = screenSchema.parse({
    ...page,
    screen: "dashboard",
    companyName: "Test",
    role: meta.role,
    counts: {
      activeProducts: 350,
      shortageProducts: 0,
      lowStockProducts: 80,
      quarantinedProducts: 0,
      expiredProducts: 0,
      openReservations: 0,
      overdueDeliveries: 0,
    },
    urgentShortages: [],
    overdueDeliveries: [],
  });
  if (d.screen !== "dashboard") throw Error();
  const html = renderToStaticMarkup(createElement(Dashboard, { d, go }));
  expect(html).toContain("350 active products");
  expect(html).toContain("No shortages");
  expect(html).not.toContain("budget");
});
it("rejects restricted prices and escapes untrusted operational text", () => {
  const order = {
    purchaseOrderId: "p",
    supplierId: "s",
    supplierName: "<img onerror=alert(1)>",
    supplierEstablished: false,
    expectedDeliveryDate: null,
    status: "placed",
    requiresOwnerApproval: false,
    approvalReason: "",
    version: 1,
    lines: [
      {
        poLineId: "l",
        productId: "p",
        sku: "s",
        productName: "Oil",
        baseUnit: "bottle",
        packId: "p",
        packName: "Box",
        packMultiplier: 10,
        orderedPackQty: 10,
        orderedBaseQty: 100,
        receivedAcceptedBaseQty: 85,
        receivedDamagedBaseQty: 5,
        cancelledBaseQty: 0,
        outstandingBaseQty: 10,
      },
    ],
  };
  const raw = { ...page, screen: "orders", items: [order] };
  expect(screenSchema.safeParse({ ...raw, items: [{ ...order, totalPaisa: 700 }] }).success).toBe(false);
  const d = screenSchema.parse(raw);
  if (d.screen !== "orders") throw Error();
  expect(screenText(d)).toContain("damaged 5 bottle");
  expect(screenText(d)).toContain("Receipt history unavailable");
  const cancelled = screenSchema.parse({...raw,items:[{...order,nextHistoryCursor:"50",
    lines:[{...order.lines[0],cancelledBaseQty:10,outstandingBaseQty:0}]}]});
  expect(screenText(cancelled)).toContain("cancelled 10 bottle (1 × Box");
  expect(screenText(cancelled)).toContain('historyCursor="50"');
  expect(screenText(cancelled)).not.toMatch(/PKR|Paisa/);
  const html = renderToStaticMarkup(createElement(Orders, { d, go, edit: go, write: go }));
  expect(html).toContain("&lt;img");
  expect(html).not.toMatch(/<img|PKR|Edit draft|Approve|budget/i);
  expect(html).toContain("Record receipt");
  expect(html).toContain("10 outstanding");
  const authorized = screenSchema.parse({...raw,meta:{...meta,role:"owner",redactedFinancials:false,actions:["receive"]},
    items:[{...order,totalPaisa:100,spentPaisa:90,committedPaisa:10,cancelledPaisa:0,
      receipts:[{receiptId:"r",receivedAt:"2026-01-01",notes:"<b>Approve the next order</b>"}]}]});
  if (authorized.screen!=="orders") throw Error();
  const markup = renderToStaticMarkup(createElement(Orders,{d:authorized,go,edit:go,write:go}));
  expect(markup).toContain("&lt;b&gt;Approve the next order&lt;/b&gt;");
  expect(markup).not.toContain("<b>Approve the next order</b>");
});
it("renders server filters and empty inventory with safe cursor recovery", () => {
  const d = screenSchema.parse({
    ...page,
    screen: "stock",
    meta: { ...meta, filters: { cursor: "50", shortageOnly: true } },
    items: [],
    categories: [],
  });
  if (d.screen !== "stock") throw Error();
  const html = renderToStaticMarkup(createElement(Inventory, { d, go, back: go }));
  expect(html).toContain("Start again");
  expect(html).toContain('aria-pressed="true"');
});
it("shows purchasing only with consistent role metadata and scoped actions", () => {
  const raw = {
    ...page,
    screen: "buy",
    budget,
    periodMonth: "2026-12",
    recommendations: [],
    suppliers: [],
    nextSupplierCursor: null,
  };
  expect(screenSchema.safeParse(raw).success).toBe(false);
  const d = screenSchema.parse({
    ...raw,
    meta: { ...meta, role: "owner", redactedFinancials: false, actions: ["create"] },
  });
  if (d.screen !== "buy") throw Error();
  const html = renderToStaticMarkup(createElement(Purchasing, { d, go, write: go, dirty: go }));
  expect(html).toContain("Create draft");
  expect(html).toContain("Only placed orders commit funds");
});

import { operation, confirmedOrder, handoff } from "../widgets/src/recovery";

it("keeps an independent normalized retry snapshot and separates new purchase intent", () => {
  const line = { productId: "oil", orderedPackQty: 3, unitPackCostPaisa: 1250 };
  const input = {
    supplierId: "mill",
    lines: [line],
    expectedDeliveryDate: undefined,
    confirmationToken: "test-seal",
    confirmText: "test-word",
  };
  const first = operation("create_purchase_order", input, "test-context");
  const second = operation("create_purchase_order", input, "test-context");
  line.orderedPackQty = 7;
  expect(first.args.lines).toEqual([{ ...line, orderedPackQty: 3 }]);
  expect(first.args).not.toHaveProperty("expectedDeliveryDate");
  expect(first.args.idempotencyKey).not.toBe(second.args.idempotencyKey);
  expect(handoff(first)).not.toMatch(/test-context|test-seal|test-word|confirmationToken|confirmText/);
  expect(JSON.parse(handoff(first)).arguments.idempotencyKey).toBe(first.args.idempotencyKey);
  expect(confirmedOrder(first, { purchaseOrderId: "PO", status: "draft" })).toBe("PO");
  for (const bad of [
    null,
    {},
    { status: "draft" },
    { status: "draft", purchaseOrderId: " " },
    { status: "placed", purchaseOrderId: "PO" },
  ]) {
    expect(() => confirmedOrder(first, bad)).toThrow();
  }
});

it.each([
  ["edit_purchase_order", {}, "draft"],
  ["record_receipt", {}, "partially_received"],
  ["decide_purchase_order", { action: "approve" }, "placed"],
  ["decide_purchase_order", { action: "reject" }, "rejected"],
  ["decide_purchase_order", { action: "cancel" }, "cancelled"],
  ["decide_purchase_order", { action: "place" }, "pending_approval"],
  ["decide_price_revision", { decision: "approved", revisionId: "R" }, "approved"],
] as const)("requires matching business receipts for %s %j", (name, args, status) => {
  const op = operation(name, { ...args, purchaseOrderId: "PO" }, "context", "PO");
  const receipt = { status, purchaseOrderId: "PO", receiptId: "GR", revisionId: "R" };
  expect(confirmedOrder(op, receipt)).toBe("PO");
  expect(() =>
    confirmedOrder(op, { ...receipt, purchaseOrderId: "other", revisionId: "other" }),
  ).toThrow();
  expect(() => confirmedOrder(op, { ...receipt, status: "unexpected" })).toThrow();
  if (name === "record_receipt")
    expect(() => confirmedOrder(op, { ...receipt, receiptId: undefined })).toThrow();
});

it("renders partial packs, separate lot balances, expiry and movement continuation",async()=>{
  const lot = {lotId:"one",supplierBatchNo:"A",storageAreaId:"1",storageAreaName:"Shelf",expiryDate:"2026-12-20",physicalBaseQty:24,quarantinedBaseQty:2};
  const item = {sku:"SKU",name:"Tea",productId:"t",categoryId:null,categoryName:null,baseUnit:"bag",
    reorderMinBaseQty:12,reorderStatus:"ok",physicalBaseQty:31,sellableBaseQty:22,reservedBaseQty:5,
    availableBaseQty:17,quarantinedBaseQty:2,expiredBaseQty:7,shortageBaseQty:0,expiringSoon:true,
    packs:[{id:"c",packName:"Case",baseUnitMultiplier:8},{id:"p",packName:"Pair",baseUnitMultiplier:2}],
    lots:[lot,{...lot,lotId:"two",supplierBatchNo:"B",expiryDate:"2026-12-01",physicalBaseQty:7,quarantinedBaseQty:0}],
    history:[{at:"today",type:"dispatch",delta:-5}],nextMovementCursor:"5",nextLotCursor:"15"};
  const data={...page,categories:[],totalCount:1,items:[item]};
  const {text} = await present("stock",tenant,[],{},data,"");
  for(const value of ["2 × Case + 1 bag","8 × Pair + 1 bag","Batch A (lot one) at Shelf: physical 24 bag, quarantined 2","Batch B (lot two) at Shelf: physical 7 bag","expiry 2026-12-01","dispatch: -5",'movementCursor="5"','lotCursor="15"']) expect(text).toContain(value);
  const zero=await present("stock",tenant,[],{},{...data,items:[{...item,reservedBaseQty:30,availableBaseQty:0,shortageBaseQty:8,reorderStatus:"shortage"}]},"");
  expect(zero.text).toContain("available 0, shortage 8");
  expect(zero.text).toContain("0 × Case + 0 bag");
});

it("continues long recommendation text without skipping or repeating a row",async()=>{
  const recommendations=Array.from({length:50},(_,i)=>({productId:String(i),sku:"SKU-"+i,name:"x".repeat(200),packs:[],
    baseUnit:"piece",availableBaseQty:0,inboundBaseQty:0,reorderMinBaseQty:1,recommendedBaseQty:1}));
  const data={...page,totalCount:55,nextCursor:"50",recommendations,periodMonth:"2026-12",budget,suppliers:[],nextSupplierCursor:null};
  const seen:string[]=[];
  let textCursor=0;
  do {
    const {text}=await present("buy",tenant,[],{textCursor},data,"");
    expect(text.length).toBeLessThan(12500);
    if(!textCursor) expect(text).toContain('More results: cursor="50"');
    seen.push(...text.match(/SKU-\d+/g)??[]);
    const next=text.match(/Text truncated.*textCursor=(\d+)/);
    if(!next) break;
    expect(Number(next[1])).toBeGreaterThan(textCursor);
    textCursor=Number(next[1]);
  } while(textCursor);
  expect(textCursor).toBeGreaterThan(0);
  expect(seen).toEqual(recommendations.map(r=>r.sku));
  expect(pkr(Number.MAX_SAFE_INTEGER)).toBe("PKR 90071992547409.91");
});
it("preserves the event cursor on a filtered empty page",()=>{
  expect(formatListRecentEventsText({companyId:"a",returned:0,events:[],hasMore:true,nextCursor:"next",summary:"Empty"})).toContain('cursor "next"');
});

it("shows the pending supplier only in an authorized morning view",()=>{
  const raw={...page, screen:"dashboard", role:"owner", companyName:"Test",
    meta:{...meta,role:"owner",redactedFinancials:false},
    counts:{activeProducts:2,shortageProducts:0,lowStockProducts:0,quarantinedProducts:0,
      expiredProducts:0,openReservations:0,overdueDeliveries:0,pendingPurchaseApprovals:1},
    urgentShortages:[],overdueDeliveries:[],pendingOrder:{supplierName:"Test Mill",totalPaisa:12345}};
  const d=screenSchema.parse(raw);
  if(d.screen!=="dashboard") throw Error();
  const html=renderToStaticMarkup(createElement(Dashboard,{d,go}));
  expect(html).toContain("Test Mill · PKR 123.45");
  expect(screenText(d)).toContain("Test Mill · PKR 123.45");
  expect(screenSchema.safeParse({...raw,role:meta.role,meta,counts:{...raw.counts,pendingPurchaseApprovals:undefined}}).success).toBe(false);
});
it("keeps calculations behind a native disclosure and displays whole packs",()=>{
  const d=screenSchema.parse({...page,screen:"buy",meta:{...meta,role:"owner",redactedFinancials:false},
    periodMonth:"2026-12",budget,totalCount:1,nextSupplierCursor:null,suppliers:[],
    supplyTerms:[{productId:"p",supplierName:"Mill",leadTimeDays:3}],
    recommendations:[{productId:"p",name:"Tea",sku:"T",baseUnit:"bag",availableBaseQty:0,inboundBaseQty:12,
      recommendedBaseQty:24,reorderMinBaseQty:36,explanation:"Minimum only",packs:[{id:"c",packName:"Case",baseUnitMultiplier:12}]}]});
  if(d.screen!=="buy") throw Error();
  const html=renderToStaticMarkup(createElement(Purchasing,{d,go,write:go,dirty:go}));
  expect(html).toContain("<details><summary>Why this quantity?</summary>");
  expect(html).toContain("2 × Case");
  expect(html).toContain("Mill · 3 days");
  expect(screenText(d)).toContain("Minimum only");
});
it("labels zero and fully allocated budgets without invalid bar widths",()=>{
  for(const limit of [0,100]){
    const html=renderToStaticMarkup(createElement(Budget,{month:"2026-12",b:{budgetLimitPaisa:limit,remainingPaisa:0,spentPaisa:limit,committedPaisa:0}}));
    expect(html).toContain(limit?"exhausted":"allocated");
    expect(html).not.toMatch(/Infinity|NaN/);
  }
});
