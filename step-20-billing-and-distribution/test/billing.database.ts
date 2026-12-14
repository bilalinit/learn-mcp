import {transactionEvidence,transactionOutcome} from "../src/db/mutation-status.ts";
import {readSubscription} from "../src/db/subscriptions.ts";
import {reconcileSubscription} from "../src/billing/reconcile.ts";
import {beginSession,saveSession} from "../src/db/billing-checkout.ts";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { acceptJob, jobOutcome, verifyJobEntitlement } from "../src/db/billing-jobs.ts";
// Run explicitly with Node 24. No fallback to dev, deployed or arbitrary URLs.
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { verifyTestConnections } from "../scripts/verify-test-connections.ts";
import { resolveVerifiedTestUrls } from "../scripts/env.ts";
import { testBranch } from "../scripts/neon-targets.ts";
import { getSubscription } from "../src/db/subscriptions.ts";
import { forTenantOnClient, withPgClient } from "../src/db/client.ts";
import type { TenantContext } from "../src/auth/tenant.ts";

const step = resolve(import.meta.dirname,"..");
assert.equal(testBranch,"br-proud-fog-ambo6opu");
const urls = resolveVerifiedTestUrls(step);
await verifyTestConnections(step);
const bindings = {
  HYPERDRIVE: {connectionString:urls.TEST_HYPERDRIVE_DATABASE_URL},
  HYPERDRIVE_ENTERPRISE: {connectionString:urls.TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL},
};
for (const tier of ["shared","enterprise"] as const) {
  const dbBindingName = tier === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE";
  const owner = tier === "shared" ? urls.TEST_DATABASE_URL : urls.TEST_ENTERPRISE_DATABASE_URL;
  const connector = bindings[dbBindingName].connectionString;
  const tenant = (): TenantContext => ({
    orgId:"billing_test_"+crypto.randomUUID(), userId:"test_member", requestId:crypto.randomUUID(),
    role:"member", companyName:"Synthetic",userName:"Fixture", tier, dbBindingName,
  });
  test(tier+" resolves interrupted transactions and refuses legacy jobs",async()=>{
    const t=tenant();
    await withPgClient(connector,async c=>{
      for(const terminal of ["COMMIT","ROLLBACK"]){
        await c.query("BEGIN");
        const {db,xid}=await transactionEvidence(c);
        await c.query(terminal);
        assert.equal(await transactionOutcome(c,db,xid),terminal==="COMMIT"?"accepted":"not_started");
        assert.equal(await transactionOutcome(c,db+"other",xid),"unknown");
      }
      for(const kind of ["import","report"] as const)
        assert.equal(await forTenantOnClient(c,t,client=>verifyJobEntitlement(client,t,kind,"legacy")),false);
    });
  });
  test(tier + " restricted grants, ownership, forced policies and complete ledger checksums", async () => {
    await withPgClient(connector, async client => {
      const rows = (await client.query(`SELECT current_user AS actor,pg_get_userbyid(relowner) AS owner,
        relrowsecurity AND relforcerowsecurity AS forced,
        has_table_privilege(oid,'TRUNCATE,DELETE,UPDATE,TRIGGER,REFERENCES,MAINTAIN') OR
        has_any_column_privilege(oid,'UPDATE') OR has_table_privilege(relowner,oid,'TRUNCATE') AS elevated,
        has_table_privilege(oid,'SELECT') AND has_column_privilege(oid,'org_id','INSERT') AS readable
        FROM pg_class WHERE oid IN ('public.billing_plans'::regclass,'public.company_subscriptions'::regclass)`)).rows;
      assert.equal(rows.length,2);
      for (const row of rows) assert.deepEqual(row,{actor:"stockroom_connector",owner:"step20_test_owner",
        forced:true,elevated:false,readable:true});
      assert.deepEqual((await client.query(`SELECT attname FROM pg_attribute
        WHERE attrelid='public.company_subscriptions'::regclass AND attnum>0 AND
        has_column_privilege(attrelid,attnum,'INSERT')`)).rows,[{attname:"org_id"}]);
    });
    await withPgClient(owner,async c=>{
      const dir=resolve(step,"db/migrations");
      const files=readdirSync(dir).filter(f=>f.endsWith(".sql")).sort();
      const ledger=(await c.query("SELECT filename,checksum FROM public.schema_migrations ORDER BY filename")).rows;
      assert.deepEqual(ledger.map(row=>row.filename),files);
      for (const {filename,checksum} of ledger) {
        const sql=readFileSync(resolve(dir,filename),"utf8");
        const hashes=[sql,sql.replace(/\r\n/g,"\n")].map(s=>createHash("sha256").update(s).digest("hex"));
        assert.ok(hashes.includes(checksum),"Checksum mismatch for "+filename);
      }
    });
  });

  test(tier + " concurrent first use, isolation and paid preservation",async () => {
    const a=tenant(), b=tenant();
    try {
      const states = await Promise.all([a,a,a,b].map(t => getSubscription(bindings,t)));
      for (const {entitlement} of states) assert.equal(entitlement.plan,"free");
      await withPgClient(connector, async c => {
        await forTenantOnClient(c,a,async client => {
          for (const table of ["company_subscriptions","billing_plans"]) {
            const rows = (await client.query("SELECT org_id FROM public."+table+" WHERE org_id IN ($1,$2)",[a.orgId,b.orgId])).rows;
            assert.equal(rows.length,table==="billing_plans"?3:1);
            assert.ok(rows.every(r => r.org_id===a.orgId));
          }
        });
        for (const sql of [
          "INSERT INTO public.company_subscriptions(org_id) VALUES ($1)",
          "INSERT INTO public.billing_plans VALUES ($1,'free',1,'USD',0,100,2,1,true,true)",
          "UPDATE public.company_subscriptions SET plan_code='pro' WHERE org_id=$1",
          "UPDATE public.billing_plans SET reports=999 WHERE org_id=$1",
          "INSERT INTO public.company_subscriptions(org_id,plan_code) VALUES ($1,'pro')",
        ]) await assert.rejects(forTenantOnClient(c,a,client=>client.query(sql,[b.orgId])),{code:"42501"});
        await assert.rejects(forTenantOnClient(c,a,client=>client.query(
          "INSERT INTO public.billing_plans VALUES ($1,'fake',1,'USD',0,999,2,1,true,true)",[a.orgId])),{code:"23514"});
      });
      // The connector cannot manufacture a paid plan. Only the fixture owner sets it up.
      await withPgClient(owner, c => forTenantOnClient(c,b,async client => {
        const r = await client.query(`UPDATE public.company_subscriptions SET plan_code='pro',status='active',
          revision=2,paid_through=now()+interval '1 day',stripe_customer_id=$1,stripe_subscription_id=$1
          WHERE org_id=$1 AND status='free'`,[b.orgId]);
        assert.equal(r.rowCount,1);
      }));
      for (const t of [a,b,b]) assert.equal((await getSubscription(bindings,t)).entitlement.plan,t===a?"free":"pro");
    } finally {
      await withPgClient(owner,async c=>{
        for (const t of [a,b]) await forTenantOnClient(c,t,async client=>{
          await client.query("DELETE FROM public.company_subscriptions WHERE org_id=$1",[t.orgId]);
          await client.query("DELETE FROM public.billing_plans WHERE org_id=$1",[t.orgId]);
        });
      });
    }
  });
  test(tier+" job RLS, immutable identity, effective cancellation and non-revival",async()=>{
    const t=tenant(), other=tenant();
    const jobIds=["imp_fixture","rpt_fixture","rpt_untouched"];
    try {
      await Promise.all([t,other].map(x=>getSubscription(bindings,x)));
      await withPgClient(connector,async c=>{
        const acl=(await c.query(`SELECT relrowsecurity AND relforcerowsecurity AS forced,
          pg_get_userbyid(relowner) AS owner,
          has_table_privilege(relowner,oid,'TRUNCATE') OR
          has_table_privilege(oid,'DELETE,TRUNCATE,UPDATE,TRIGGER,REFERENCES,MAINTAIN')
          OR has_column_privilege(oid,'requester','UPDATE') AS elevated,
          has_column_privilege(oid,'state','UPDATE') AND has_column_privilege(oid,'operation_id','INSERT') AS allowed
          FROM pg_class WHERE oid='public.billing_job_entitlements'::regclass`)).rows;
        assert.deepEqual(acl,[{forced:true,owner:"step20_test_owner",elevated:false,allowed:true}]);
        const policy=(await c.query(`SELECT cmd,qual,with_check FROM pg_policies
          WHERE schemaname='public' AND tablename='billing_job_entitlements'`)).rows;
        assert.equal(policy.length,1);
        assert.equal(policy[0].cmd,"ALL");
        assert.match(policy[0].qual,/app\.tenant_id/);
        assert.equal(policy[0].qual,policy[0].with_check);

        const start=async (id:string,kind:"import"|"report")=>{
          const {entitlement,observed}=await getSubscription(bindings,t);
          const op = {nonce:crypto.randomUUID(),scope:"fixture",issued:observed,digest:"a".repeat(64),kind};
          const proof = await forTenantOnClient(c,t,async client=>{
            if(kind==="import") await client.query("INSERT INTO public.order_imports(org_id,import_id,user_id,total_rows) VALUES ($1,$2,$3,100)",[t.orgId,id,t.userId]);
            else await client.query(`INSERT INTO public.sales_reports(org_id,run_id,starter_user_id,report_year,window_start,window_end)
              VALUES ($1,$2,$3,2026,'2026-01-01','2027-01-01')`,[t.orgId,id,t.userId]);
            await acceptJob(client,t,kind,id,{tenant:t,period:"2026-12",
              op,
              grant:{...entitlement,observed,scope:"fixture"}});
            return transactionEvidence(client);
          });
          await forTenantOnClient(c,t,async client=>{
            const evidence = {...proof,op,reference:id,tool:kind};
            assert.equal(await jobOutcome(client,t,evidence),"accepted");
            assert.equal(await jobOutcome(client,t,{...evidence,reference:"wrong"}),"unknown");
          });
        };
        const check=(id:string,actor=t)=>forTenantOnClient(c,actor,client=>
          verifyJobEntitlement(client,actor,id.startsWith("imp")?"import":"report",id));
        await start("rpt_free","report");
        await assert.rejects(forTenantOnClient(c,t,client=>client.query(
          "UPDATE public.company_subscriptions SET revision=99 WHERE org_id=$1",[t.orgId])),{code:"42501"});
        await assert.rejects(forTenantOnClient(c,t,client=>client.query(
          "UPDATE public.billing_job_entitlements SET requester=$2 WHERE org_id=$1",[t.orgId,"changed"])),{code:"42501"});
        assert.ok(await check("rpt_free"));
        const update=(sql:string)=>withPgClient(owner,o=>forTenantOnClient(o,t,client=>
          client.query("UPDATE public.company_subscriptions SET "+sql+" WHERE org_id=$1",[t.orgId])));
        const paid="plan_code='pro',status='active',paid_through=now()+interval '1 day',stripe_customer_id=$1,stripe_subscription_id=$1";
        await update(paid+",revision=2");
        for(const id of jobIds) await start(id,id.startsWith("imp")?"import":"report");
        assert.equal(await check(jobIds[0],other),false);
        assert.equal(await check(jobIds[1],{...t,userId:"foreign"}),false);
        await forTenantOnClient(c,other,async client=>{
          assert.equal((await client.query("SELECT * FROM public.billing_job_entitlements WHERE org_id=$1",[t.orgId])).rowCount,0);
          assert.equal((await client.query("UPDATE public.billing_job_entitlements SET state='completed' WHERE org_id=$1",[t.orgId])).rowCount,0);
        });
        await update("status='scheduled',next_plan='free',next_version=1,change_at=now()+interval '1 hour',revision=3");
        assert.ok(await check(jobIds[0]));
        assert.ok(await check(jobIds[1]));
        // Move the synthetic schedule to the present. No finalization event has arrived.
        await update("change_at=now(),revision=4");
        assert.equal(await check(jobIds[0]),false);
        await assert.rejects(update("status='active',next_plan=NULL,next_version=NULL,change_at=NULL,revision=5"),
          {code:"P0001"});
        await update("status='cancelled',plan_code='free',effective_from=now(),cancelled_at=now(),paid_through=NULL,stripe_customer_id=NULL,stripe_subscription_id=NULL,change_at=NULL,next_plan=NULL,next_version=NULL,revision=5,entitlement_version=2");
        assert.equal(await check(jobIds[0]),false);
        assert.equal(await check(jobIds[0]),false);
        assert.equal(await check(jobIds[1]),false);
        await update(paid+",cancelled_at=NULL,revision=6");
        for(const id of jobIds) assert.equal(await check(id),false);
      });
    } finally {
      await withPgClient(owner,async c=>{
        for(const actor of [t,other]) await forTenantOnClient(c,actor,async client=>{
          for(const table of ["sales_reports","order_imports","company_subscriptions","billing_plans"])
            await client.query("DELETE FROM public."+table+" WHERE org_id=$1",[actor.orgId]);
        });
      });
    }
  });

  test(tier+" signed reconciliation under connector RLS",async()=>{
    const t=tenant(), other=tenant(),stage="staging",id="cs_test_"+crypto.randomUUID().replaceAll("-","");
    const config={...bindings,WORKER_NAME:"learn-mcp-step-20-staging",BILLING_LEDGER_SECRET:crypto.randomUUID()};
    const end=Math.floor(Date.now()/1000)+86400;
    let paid=true,pending=false,deleted=false,cancel:number|null=null;
    const api={stage,checkout:async()=>({id,status:"complete",customer:"cus_A",subscription:"sub_A",payment_status:"paid"}),subscription:async()=>({paid,pending,start:end-2592000,deleted,end,cancel})} as unknown as ReturnType<typeof import("../src/billing/stripe.ts").adapter>;
    const run=(event:string,created:number,actor=t)=>reconcileSubscription(config,actor,{ref:id,id:event,created},api);
    try{
      await Promise.all([t,other].map(x=>getSubscription(bindings,x)));
      await withPgClient(connector,async c=>{
        const acl=await c.query(`SELECT relforcerowsecurity AND relrowsecurity AND pg_get_userbyid(relowner)='step20_test_owner' AND NOT has_table_privilege(oid,'DELETE,TRUNCATE,UPDATE') AND NOT has_table_privilege(relowner,oid,'TRUNCATE') AS safe FROM pg_class WHERE oid IN ('public.billing_events'::regclass,'public.billing_checkout_sessions'::regclass,'public.billing_routes'::regclass)`);
        assert.deepEqual(acl.rows,Array(3).fill({safe:true}));
        await forTenantOnClient(c,t,async client=>{
          const op=await beginSession(client,t.orgId,stage,"pro");
          await saveSession(client,t.orgId,stage,op,id,end);
        });
        await assert.rejects(run("evt_missing",1,other),/Missing mapping/);
        await Promise.all([run("evt_A",2),run("evt_A",2)]);
        const read=()=>forTenantOnClient(c,t,client=>readSubscription(client,t.orgId,false,config));
        assert.equal((await read()).state.revision,2);
        const activated = (await read()).entitlement;
        assert.equal(activated.plan,"pro");
        assert.deepEqual(activated.cycle,{start:(end-2592000)*1000,key:end*1000,end:end*1000,cancels:false});
        const version=(await read()).state.entitlement_version;
        paid=false;pending=true;await run("evt_pending",2);
        assert.equal((await read()).state.revision,2);
        pending=false;await run("evt_B",2);
        assert.equal((await read()).entitlement.plan,"free");
        paid=true;await run("evt_old",1);
        assert.equal((await read()).state.revision,3);
        await run("evt_recovered",3);
        assert.deepEqual((await read()).entitlement.cycle, activated.cycle);
        assert.equal((await read()).state.entitlement_version,version+1);
        cancel=end;await run("evt_schedule",4);
        assert.equal((await read()).state.status,"scheduled");
        assert.deepEqual((await read()).entitlement.cycle, {...activated.cycle,cancels:true});
        deleted=true;await run("evt_closed",5);
        assert.equal((await read()).state.entitlement_version,version+2);
        assert.equal((await read()).entitlement.plan,"free");
        assert.equal((await getSubscription(bindings,other)).entitlement.plan,"free");
      });
    }finally{
      await withPgClient(owner,async c=>{for(const x of [t,other])await forTenantOnClient(c,x,async client=>{
        for(const table of ["billing_events","billing_checkout_sessions","company_subscriptions","billing_plans"])await client.query("DELETE FROM public."+table+" WHERE org_id=$1",[x.orgId]);
      })});
    }
  });
}

import {publishRoute,resolveBillingRoute,locator} from "../src/db/billing-routing.ts";
test("shared encrypted locator resolves enterprise and shared destinations only by exact reference",async()=>{
 const secret=crypto.randomUUID(), config={...bindings,BILLING_ROUTE_SECRET:secret};
 const service="__billing_route_v1__",ids=["cs_test_","sub_"].map(x=>x+crypto.randomUUID().replaceAll("-",""));
 const keys=await Promise.all(ids.map(async id=>(await locator(secret,"staging",id)).hash));
 try{
 for(const id of ids){
 const org="synthetic_"+crypto.randomUUID();
 await assert.rejects(resolveBillingRoute(config,"staging",id));
 await publishRoute(config,"staging",id,org);
 assert.equal(await resolveBillingRoute(config,"staging",id),org);
 await assert.rejects(publishRoute(config,"staging",id,"conflicting"),/conflict/);
 await assert.rejects(resolveBillingRoute(config,"production",id));
 await withPgClient(urls.TEST_HYPERDRIVE_DATABASE_URL,c=>forTenantOnClient(c,org,async client=>{
 assert.equal((await client.query("SELECT locator FROM public.billing_routes WHERE org_id=$1",[service])).rowCount,0);
 }));
 }
 await withPgClient(urls.TEST_HYPERDRIVE_DATABASE_URL,c=>forTenantOnClient(c,service,async client=>{
 assert.equal((await client.query("SELECT org_id FROM public.company_subscriptions")).rowCount,0);
 }));
 }finally{
 await withPgClient(urls.TEST_DATABASE_URL,c=>forTenantOnClient(c,service,async client=>{
 await client.query("DELETE FROM public.billing_routes WHERE org_id=$1 AND locator=ANY($2)",[service,keys]);
 }));
 }
});
