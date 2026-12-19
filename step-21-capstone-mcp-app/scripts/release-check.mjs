import assert from "node:assert/strict";
import fs from "node:fs";
import {pathToFileURL} from "node:url";
import {stagingEndpoint,productionEndpoint} from "./neon-targets.ts";

export function target(mode) {
  assert(["staging","production"].includes(mode));
  const name="learn-mcp-step-21"+(mode==="staging"?"-staging":"");
  return {name, origin:"https://"+name+".bilalsaeedwork4.workers.dev"};
}

export function authorize(e) {
  target(e.MODE);
  assert(e.CLOUDFLARE_API_TOKEN && e.CLOUDFLARE_ACCOUNT_ID==="a8998e63c401b05224220e400983cd59");
  assert.match(e.GITHUB_SHA,/^[a-f0-9]{40}$/);
  assert.equal(e.PREFLIGHT_SHA,e.GITHUB_SHA);
  assert.equal(e.GITHUB_RUN_ATTEMPT,"1");
}

export async function smoke(mode) {
  const {origin}=target(mode);
  async function request(path,code=200) {
    const r=await fetch(origin+path,{redirect:"error",signal:AbortSignal.timeout(20000),
      ...(code===401?{method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:"{}"}:{})});
    assert.equal(r.status,code);
    if(!path.startsWith("/.well-known")) assert.match(r.headers.get("cache-control")??"",/no-store/i);
    return r;
  }
  assert((await request("/sign-in")).headers.has("content-security-policy"));
  assert.equal(await (await request("/api/auth/get-session")).json(),null);
  const challenge=await request("/mcp",401);
  const path="/.well-known/oauth-protected-resource/mcp";
  assert(challenge.headers.get("www-authenticate")?.includes(origin+path));
  const meta=await (await request(path)).json();
  assert.equal(meta.resource,origin+"/mcp");
  assert(meta.authorization_servers.includes(origin+"/api/auth"));
  assert.equal((await (await request("/.well-known/oauth-authorization-server")).json()).issuer,origin+"/api/auth");
  console.log("Public smoke passed",origin);
}

export async function inspect(mode,phase,token) {
  const {name,origin}=target(mode);
  const dir=".cloudflare/output/v1/workers/default/";
  const cfg=JSON.parse(fs.readFileSync(dir+"worker.config.json","utf8"));
  const env=cfg.env;
  assert.equal(cfg.name,name);
  assert.equal(env.BETTER_AUTH_URL.value,origin);
  assert.equal(env.WORKER_NAME.value,name);
  const script="/workers/scripts/"+name;
  async function read(path,binary=false) {
    const r=await fetch("https://api.cloudflare.com/client/v4/accounts/a8998e63c401b05224220e400983cd59"+path,
      {headers:{Authorization:"Bearer "+token},redirect:"error",signal:AbortSignal.timeout(45000)});
    assert(r.ok,"Cloudflare read failed "+path+" "+r.status);
    if(binary) return Buffer.from(await r.arrayBuffer());
    const body=await r.json();
    assert(body.success);
    return body.result;
  }
  assert.deepEqual((await read(script+"/secrets")).map(x=>x.name).sort(),["BETTER_AUTH_SECRET","REQUEST_STATE_SECRET"]);
  const hyper=await read("/hyperdrive/configs/"+env.HYPERDRIVE.id);
  assert(hyper.caching.disabled && hyper.origin.user==="stockroom_connector" && hyper.origin.database==="neondb");
  assert.equal(hyper.origin.host,mode==="staging"?stagingEndpoint:productionEndpoint);
  const versions=(await read(script+"/deployments")).deployments[0].versions;
  assert(versions.length===1 && versions[0].percentage===100 && versions[0].version_id);
  console.log(name,phase,versions[0].version_id);
  if(phase==="before") return versions[0].version_id;
  const s=await read(script+"/settings"),o=s.observability;
  assert(o.redact_query_string && o.logs.enabled && o.logs.invocation_logs===false && o.traces.enabled);
  const b=Object.fromEntries(s.bindings.map(x=>[x.name,x]));
  assert.deepEqual(Object.keys(b).sort(),Object.keys(env).sort());
  assert.equal(b.DB.database_id,env.DB.id);
  assert.equal(b.HYPERDRIVE.id,env.HYPERDRIVE.id);
  assert.equal(b.TENANT_SETTINGS.namespace_id,env.TENANT_SETTINGS.id);
  assert.equal(b.EVENTS_QUEUE.queue_name,name+"-events");
  assert.equal(b.PURCHASE_ORDER_WORKFLOW.workflow_name,name+"-purchase-orders");
  assert.equal((await read("/workflows/"+name+"-purchase-orders")).class_name,"PurchaseOrderWorkflow");
  for(const key of ["TENANT_EVENTS","USER_STATE"]) assert.equal(b[key].class_name,env[key].exportName);
  for(const key of ["AUTH_RATE_LIMIT","MCP_RATE_LIMIT"]) {
    assert.equal(String(b[key].namespace_id),env[key].namespace);
    assert.deepEqual(b[key].simple,env[key].simple);
  }
  for(const key of ["WORKER_NAME","BETTER_AUTH_URL"]) assert.equal(b[key].text,env[key].value);
  assert.deepEqual((await read(script+"/schedules")).schedules.map(x=>x.cron),["0 3 * * *"]);
  const domain=await read(script+"/subdomain");
  assert(domain.enabled && domain.previews_enabled===false);
  for(const suffix of ["-events","-events-dlq"]) {
    const queues=(await read("/queues?name="+name+suffix)).filter(q=>q.queue_name===name+suffix);
    assert.equal(queues.length,1);
    const cs=await read("/queues/"+queues[0].queue_id+"/consumers");
    assert.equal(cs.length,1);
    assert.equal(cs[0].script,name);
    assert.equal(cs[0].dead_letter_queue??null,suffix==="-events"?name+"-events-dlq":null);
    assert.equal(cs[0].settings.max_retries,suffix==="-events"?3:1);
  }
  const bytes=await read(script+"/content/v2",true);
  for(const f of fs.readdirSync(dir+"bundle",{recursive:true}).filter(x=>x.endsWith(".js"))) {
    assert(bytes.includes(fs.readFileSync(dir+"bundle/"+f)),"Deployed module mismatch "+f);
  }
  return versions[0].version_id;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const phase=process.argv[2], e=process.env;
  if(phase==="smoke") await smoke(e.MODE);
  else {
    assert(["before","after"].includes(phase));
    authorize(e);
    const file=e.RUNNER_TEMP+"/step21-previous";
    const version=await inspect(e.MODE,phase,e.CLOUDFLARE_API_TOKEN);
    if(phase==="before") fs.writeFileSync(file,version);
    else assert.notEqual(version,fs.readFileSync(file,"utf8"));
  }
}

