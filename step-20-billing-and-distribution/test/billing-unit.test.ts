import { confirmedRollback,forTenantOnClient,type DatabaseClient } from "../src/db/client";
import { policies } from "../src/billing/enforce";
import { expectedTools } from "./fixtures/step-20-contract";
import { describe, expect, it, vi } from "vitest";
import { plans, verifyCatalogue } from "../src/db/billing-plans";
import { effectiveEntitlement, getSubscription, type Subscription } from "../src/db/subscriptions";
import type { TenantContext } from "../src/auth/tenant";
import { month } from "../src/do/company-usage";
import { accountingPolicy } from "../src/do/company-usage-helpers";

vi.mock("cloudflare:workers",()=>({DurableObject:class {}}));
vi.mock("../src/db/router.ts",()=>({forRoutedTenant:vi.fn(async (_bindings,_tenant,fn)=>
  fn({query:async()=>{throw Error("database unavailable");}},"synthetic"))}));

const active:Subscription = {
  plan_code:"business", plan_version:1,status:"active",effective_from:10,paid_through:100,
  next_plan:null,next_version:null,change_at:null,cancelled_at:null,revision:3,entitlement_version:2,
};
describe("company billing",()=>{
  it("pins all prices, quotas, currency, dashboards and insights",()=>{
    expect(plans).toEqual({
      free:{cents:0,calls:100,reports:2,imports:1},
      pro:{cents:1900,calls:2000,reports:25,imports:20},
      business:{cents:4900,calls:10000,reports:100,imports:100},
    });
    const rows:unknown[][] = [["business",4900,10000,100,100,"USD",true,true],
      ["free",0,100,2,1,"USD",true,true],["pro",1900,2000,25,20,"USD",true,true]];
    verifyCatalogue(rows);
    for (const invalid of [-1,1.5,2001,null]) {
      rows[2][2] = invalid;
      expect(()=>verifyCatalogue(rows)).toThrow();
    }
    expect(()=>verifyCatalogue(null)).toThrow();
  });
  it("propagates read failures without assuming Free",async()=>{
    await expect(getSubscription({},{} as TenantContext)).rejects.toThrow("database unavailable");
  });
  it.each([{status:"free"},{revision:1},{paid_through:null},{effective_from:60},{next_plan:"pro"},
    {status:"scheduled"},{cancelled_at:30} ] as const)("refuses inconsistent state %j",patch=>{
    expect(()=>effectiveEntitlement({...active,...patch},50)).toThrow();
  });
  it.each(["free","pro"] as const)("applies scheduled change to %s at the exact instant",next_plan=>{
    const scheduled:Subscription = {...active,status:"scheduled",next_plan,next_version:1,change_at:70};
    expect(effectiveEntitlement(scheduled,69)).toMatchObject({plan:"business",validUntil:70});
    expect(effectiveEntitlement(scheduled,70).plan).toBe(next_plan);
    expect(effectiveEntitlement(scheduled,100).plan).toBe("free");
  });
  it("stops paid access on cancellation and at paid-through",()=>{
    expect(effectiveEntitlement(active,100).plan).toBe("free");
    expect(effectiveEntitlement({...active,status:"cancelled",plan_code:"free",paid_through:null,cancelled_at:10},10).plan).toBe("free");
  });
  it.each([["2028-02-29","2028-03-01"],["2027-02-28","2027-03-01"],["2026-12-31","2027-01-01"]])(
    "computes UTC reset for %s", (date,next)=>{
      expect(month(Date.parse(date+"T23:59:59.999Z")).resetAt).toBe(Date.parse(next));
    });
  it("never charges recovery, authorization failures, or confirmation prompts",()=>{
    expect(accountingPolicy).toEqual({confirmation:"free",declined:"free",invalid:"free",unauthorized:"free",
      get_my_plan:"free",upgrade_plan:"free",preflight_failed:"release",success:"commit",accepted:"commit",
      failed_after_start:"commit",redelivery:"reuse",retry:"reuse",unknown:"reconcile"});
  });
});

describe("registration and transaction evidence",()=>{
  it("requires one central registration for every audited tool including all Apps",()=>{
    const files=import.meta.glob(["../src/tools/*.ts","../src/tasks/generate-sales-report.ts"],
      {query:"?raw",import:"default",eager:true}) as Record<string,string>;
    const source=Object.values(files).join("\n");
    expect(source).not.toMatch(/\b(?:registerTool|registerAppTool)\s*\(/);
    const matches=[...source.matchAll(/registerBilledTool\(\s*server,\s*"(\w+)",\s*"(\w+)"/g)];
    expect(matches.map(m=>m[1]).sort()).toEqual(Object.keys(expectedTools).sort());
    for(const [,name,kind] of matches) expect(kind).toBe(policies[name as keyof typeof policies]);
    expect(source.match(/\}, true\s*\)/g)).toHaveLength(10);
    expect(source).toMatch(/\},\s*privateMode,?\s*\)/);
  });
  it.each(["work","COMMIT","ROLLBACK"])("only marks proven rollback at %s",async stage=>{
    const error=Error("synthetic");
    const client={query:async(sql:string)=>{if(sql===stage) throw error;}} as unknown as DatabaseClient;
    await expect(forTenantOnClient(client,"synthetic",async()=>{
      if(stage!=="COMMIT") throw error;
    })).rejects.toBe(error);
    expect(confirmedRollback(error)).toBe(stage==="work");
  });
});

it("requires matching durable admission or proven rollback for interrupted jobs", async () => {
  const {jobOutcome} = await import("../src/db/billing-jobs");
  const actor = {orgId:"fixture",userId:"member"};
  const op = {kind:"report" as const,scope:"local",nonce:crypto.randomUUID(),issued:42,digest:"a".repeat(64)};
  const evidence = {op,db:"test",reference:"job",xid:"9",tool:"report"};
  const receipt = {db:"test",requester:"member",job:"job",kind:"report",state:"accepted",
    operation_digest:op.digest,issued_ms:"42"};
  const check = (row:object|null, outcome="committed", tool="report") => {
    const query = vi.fn().mockResolvedValueOnce({rows:row?[row]:[]}).mockResolvedValueOnce({rows:[{outcome}]});
    return jobOutcome({query} as unknown as DatabaseClient,actor,{...evidence,tool});
  };
  expect(await check(receipt)).toBe("accepted");
  expect(await check({...receipt,requester:"other"})).toBe("unknown");
  expect(await check({...receipt,job:"other"})).toBe("unknown");
  expect(await check(receipt,"committed","provisional")).toBe("unknown");
  expect(await check({...receipt,state:"running"},"committed","provisional")).toBe("unknown");
  expect(await check({...receipt,state:"completed"},"committed","provisional")).toBe("accepted");
  expect(await check(null)).toBe("unknown");
  expect(await check(null,"in progress")).toBe("unknown");
  expect(await check(null,"aborted")).toBe("not_started");
});

it("restricts billing diagnostics to safe scopes", async () => {
  const {billingFailure} = await import("../src/billing/diagnostic");
  const sink = vi.spyOn(console,"error").mockImplementation(()=>{});
  try {
    billingFailure(Error("Legacy usage requires reviewed attribution private-example"));
    billingFailure(Error("Provider rejected private-example"));
    expect(sink.mock.calls.map(([event])=>event.scope)).toEqual([
      "billing.historical_attribution","billing.provider_rejected"]);
    expect(JSON.stringify(sink.mock.calls)).not.toContain("private-example");
  } finally { sink.mockRestore(); }
});
