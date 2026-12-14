import {env,withEnv} from "cloudflare:workers";
import {expect} from "vitest";
import {beginSession,saveSession,verifiedState} from "../../src/db/billing-checkout";
import {reconcileSubscription} from "../../src/billing/reconcile";
import {forRoutedTenant} from "../../src/db/router";
import type {adapter} from "../../src/billing/stripe";

// Only the provider response is synthetic. Use the real transaction lock, ledger writer and RLS.
export async function signedTransition(orgId:string,check:()=>Promise<void>){
 const tenant={orgId,tier:"shared",dbBindingName:"HYPERDRIVE"} as const;
 const bindings={...env,WORKER_NAME:"learn-mcp-step-20-staging",BILLING_LEDGER_SECRET:crypto.randomUUID()};
 const now=Math.floor(Date.now()/1000);
 let event=0;
 async function session(){
 const ref="cs_test_"+crypto.randomUUID().replaceAll("-","");
 await forRoutedTenant(bindings,tenant,async c=>{
 const op=await beginSession(c,orgId,"staging","pro");
 await saveSession(c,orgId,"staging",op,ref,now+3600);
 });
 return async(paid:boolean,end:number,deleted=false,cancel:number|null=null)=>{
 const api={stage:"staging",checkout:async()=>({id:ref,status:"complete",payment_status:"paid",customer:"cus_demo",subscription:"sub_"+ref.slice(8)}),
 subscription:async()=>({start:now-60,paid,end,deleted,cancel})} as unknown as ReturnType<typeof adapter>;
 await reconcileSubscription(bindings,tenant,{ref,id:"evt_"+(++event),created:now+event},api);
 };
 }
 const current=await session();
 await current(true,now+300);
 await current(true,now+600);
 await current(true,now+600,false,now+500);
 await current(false,now+600);
 await current(true,now+600);
 await current(false,now+600,true);
 const replacement=await session();
 await replacement(true,now+800);
 // Read the complete signed history in one tenant transaction.
 const rows=await forRoutedTenant(bindings,tenant,async c=>
   (await c.query("SELECT * FROM public.billing_events WHERE org_id=$1 ORDER BY revision",[orgId])).rows);
 expect(rows).toHaveLength(7);
 const [initial,renewed,scheduled,failed,recovered,ended,restored]=await Promise.all(
   rows.map(row=>verifiedState(row,orgId,"staging",bindings.BILLING_LEDGER_SECRET)));
 expect(initial.plan_code).toBe("pro");
 expect(renewed.entitlement_version).toBe(initial.entitlement_version);
 expect(renewed.paid_through).toBe(new Date((now+600)*1000).toISOString());
 expect(scheduled.status).toBe("scheduled");
 expect(scheduled.entitlement_version).toBe(initial.entitlement_version);
 expect(failed.plan_code).toBe("free");
 expect(failed.entitlement_version).toBeGreaterThan(initial.entitlement_version);
 expect(recovered.plan_code).toBe("pro");
 expect(recovered.entitlement_version).toBe(failed.entitlement_version);
 expect(ended.plan_code).toBe("free");
 expect(ended.closed).toBe(true);
 expect(ended.entitlement_version).toBeGreaterThan(recovered.entitlement_version);
 expect(restored.plan_code).toBe("pro");
 expect(restored.entitlement_version).toBe(ended.entitlement_version);
 await withEnv(bindings,check);
}
