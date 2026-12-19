// Operator-only. No write path for production or for an arbitrary tenant.
import { Client } from "pg";
import { companies, insertDemo } from "./demo-fixture.ts";
import { neonProjectId, stagingBranchId, stagingEndpoint } from "./neon-targets.ts";


async function main() {
  const [environment,company,mode,...extra]=process.argv.slice(2);
  if(environment!=="staging" || (company!=="A" && company!=="B") ||
    !["preview","apply"].includes(mode) || extra.length) throw Error();
  const name=companies[company];
  if(mode==="preview"){
    console.log({name,environment,products:company==="A"?350:35,warehouseAreas:12,write:false});
    return;
  }
  const { DEMO_ORG_ID:org, DEMO_OWNER_ID:user, DEMO_D1_READ_TOKEN:token }=process.env;
  if(!org || !user || !token || process.env.DEMO_ACK!==name) throw Error();
  // Verify the who_am_i pair against staging D1, independent of operator-supplied IDs.
  const response=await fetch("https://api.cloudflare.com/client/v4/accounts/a8998e63c401b05224220e400983cd59/d1/database/202fcb13-f501-4ad9-86b3-8aef1066b2cd/query",{
    method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
    body:JSON.stringify({sql:`SELECT count(*) AS matches FROM organization o
      JOIN member m ON m.organizationId=o.id JOIN tenants t ON t.org_id=o.id
      JOIN company_member_roles r ON r.org_id=o.id AND r.user_id=m.userId
      WHERE o.id=? AND o.name=? AND m.userId=? AND m.role='owner' AND r.business_role='owner'
        AND t.tier='shared' AND t.db_binding_name='HYPERDRIVE'
        AND (SELECT count(*) FROM organization WHERE name=?)=1`,params:[org,name,user,name]})
  });
  if(!response.ok) throw Error();
  const check=await response.json() as {success:boolean,result:{success:boolean,results:{matches:number}[]}[]};
  if(!check.success || !check.result[0].success || check.result[0].results[0].matches!==1) throw Error();
  const connectionString=process.env.DEMO_STAGING_CONNECTOR_URL;
  if(!connectionString) throw Error();
  const url=new URL(connectionString);
  if(url.protocol!=="postgresql:" || url.hostname!==stagingEndpoint || url.pathname!=="/neondb" ||
     url.username!=="stockroom_connector" || url.search!=="?sslmode=verify-full" ||
     (url.port && url.port!=="5432")) throw Error();
  const c=new Client({connectionString,connectionTimeoutMillis:12000});
  try {
    await c.connect();
    await c.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    const row=(await c.query("SELECT current_setting('neon.project_id') AS project,current_setting('neon.branch_id') AS branch,current_user AS actor")).rows[0];
    if(row.project!==neonProjectId || row.branch!==stagingBranchId || row.actor!=="stockroom_connector") throw Error();
    await c.query("SET LOCAL search_path=public,pg_catalog");
    await c.query("SELECT set_config('app.tenant_id',$1,true),pg_advisory_xact_lock(hashtext($1),21)",[org]);
    const result=await insertDemo(c,org,company);
    await c.query("COMMIT");
    console.log(result);
  } finally {
    await c.end(); // disconnect rolls back any uncommitted transaction
  }
}
main().catch(()=>{console.error("Demo stopped. Check mapping, privileges and existing counts before any retry.");process.exitCode=1;});
