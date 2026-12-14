import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { check, sources } from "../scripts/check-boundaries.mjs";

const tool = "src/tools/example.ts";
const usage = "src/do/company-usage-helpers.ts";
const helper = 'import { tenantObjectName, type TenantContext } from "../auth/tenant"; function usage(tenant: TenantContext){return env.COMPANY_USAGE.getByName(tenantObjectName(tenant, "company"))}';
const hook = "src/billing/webhook.ts";
const browser = "widgets/src/example.tsx";
const boundary = "src/billing/register.ts";
const wrapped = 'import {registerBilledTool} from "../billing/register"; registerBilledTool(server,"bulk_import_orders","import",handler)';
const cases = [
  [tool, 'server.registerTool("example",{},fn)', "tool-registration"],
  [tool, 'registered.update({callback:unsafe})', "tool-update"],
  [hook, "request.arrayBuffer(); resolveBillingRoute(event); verifyStripeSignature(bytes); reconcileSubscription(event)", "webhook-sequence"],
  ["cloudflare.config.ts", 'const config = {STRIPE_MODE:"live"}', "billing-key-or-live"],
  ["src/db/billing-routing.ts", 'const {metadata} = event', "webhook-metadata"],
  [tool, 'const key = "org" + ":" + company', "tenant-name"],
  [hook, "verifyStripeSignature(bytes)", "webhook-mode"],
  [usage, helper.replace("tenant: TenantContext","tenant: unknown"), "durable-object-lookup"],
  [tool, "server[method](handler)", "dynamic-boundary"],
  [tool, 'const register = registerAppTool', "boundary-alias"],
  [tool, "env.BILLING_ROUTE_SECRET", "webhook-routing"],
  [tool, 'client.query("select * from billing_routes")', "billing-table"],
  ["src/db/billing-routing.ts", "client.query(sql)", "billing-transaction"],
  [tool, "console.error(databaseUrl, accessToken)", "sensitive-log"],
  ["src/billing/stripe.ts", 'const mode = "live"', "billing-key-or-live"],
  [tool, 'ns["idFromName"]("foo")', "durable-object-lookup"],
  ["src/queues/consumer.ts", "ns?.getByName(key)", "durable-object-lookup"],
  [browser, "ns.newUniqueId()", "durable-object-lookup"],
  ["src/do/company-events.ts", "env.COMPANY_USAGE.get(id)", "usage-binding"],
  [usage, helper.replace('"company"', '"user"'), "durable-object-lookup"],
  [usage, helper.replace("tenant,", "args,"), "durable-object-lookup"],
  [usage, helper.replace("../auth/tenant","./fake"), "durable-object-lookup"],
  [tool, 'const key = "org:" + id', "tenant-name"],
  [tool, "const id = args.companyId", "untrusted-tenant"],
  [tool, "const config = {inputSchema:z.object({orgId:z.string()})}", "tool-tenant-input"],
  [tool, 'import {Client as C} from "pg"', "db-driver-import"],
  ["src/db/subscriptions.ts", "forTenantOnClient(client,tenant,write)", "billing-transaction"],
  [tool, 'db.query("update COMPANY_SUBSCRIPTIONS set plan = $1")', "billing-table"],
  [tool, 'env.STEP20_TEST_BRANCH_OWNER_URL', "owner-credential"],
  [browser, 'const {STRIPE_SECRET_KEY} = env', "stripe-secret"],
  ["src/widgets/bundles.generated.ts", 'const s = "STRIPE_WEBHOOK_SECRET"', "browser-stripe"],
  [tool, 'fetch("https://api." + "stripe.com/v1/prices")', "stripe-api"],
  [tool, 'import Stripe from "stripe"', "stripe-api"],
  ["src/billing/stripe.ts", 'const key = "sk_live_' + 'fixtureonly"', "billing-key-or-live"],
  ["src/billing/stripe.ts", 'const key = "whsec_' + 'fixtureonly"', "billing-key-or-live"],
  [browser, '<input name="cardNumber" />', "card-input"],
  ["src/index.ts", 'req.headers.get("Stripe-Signature")', "stripe-webhook"],
  [tool, 'import {lookup} from "../db/billing-routing"', "webhook-routing"],
  [hook, "const org = event.metadata.orgId", "webhook-metadata"],
  [hook, "request.json()", "webhook-raw-body"],
  [hook, "resolveBillingRoute(event)", "webhook-sequence"],
  ["src/billing/reconcile.ts", "writeSubscription()", "billing-transaction"],
  [tool, "console.log({checkoutUrl})", "sensitive-log"],
  ["src/billing/stripe.ts", "console.error(err)", "sensitive-log"],
  [tool, 'span.setAttribute("value", requestState)', "sensitive-log"],
  [tool, "logger.info(rawBody, payment, accessToken, connectionString)", "sensitive-log"],
  [tool, "env.BILLING_DISTRIBUTION", "distribution"],
  [tool, 'server.registerTool("unmetered", {}, fn)', "tool-registration"],
  [tool, 'registerAppTool(server,"unmetered",{},fn)', "tool-registration"],
  [tool, 'const add = server["registerTool"]; add("x")', "boundary-alias"],
  [tool, 'import {registerAppTool as add} from "sdk"', "boundary-alias"],
  [tool, 'server.setRequestHandler("tools/call", fn)', "extension-handler"],
  ["src/tasks/handlers.ts", 'server.setRequestHandler("tasks/start",fn)', "extension-handler"],
  ["src/events/handlers.ts", "workflow.create(job)", "work-dispatch"],
  ["src/tasks/handlers.ts", "queue.sendBatch(jobs)", "work-dispatch"],
  ["db/migrations/future.sql", "CREATE FUNCTION f() RETURNS int SECURITY /* gap */ DEFINER", "privileged-sql"],
  ["db/migrations/future.sql", "CREATE MATERIALIZED VIEW v AS SELECT 1", "privileged-sql"],
  ["db/migrations/future.sql", "ALTER ROLE runtime BYPASSRLS", "privileged-sql"],
  [tool, "const x = (", "unparseable-source"],
];
for (const [i,[file,code,rule]] of cases.entries()) {
  test("reject " + rule + " #" + i, () => {
    const errors = check(new Map([[file,code]]));
    assert.ok(errors.some(e => e.startsWith("[" + rule + "]")), errors.join("\n"));
    assert.ok(errors.every(e => !e.includes("fixtureonly")));
  });
}

test("approved boundaries accept specific shapes", () => {
  assert.deepEqual(check(new Map([
    [usage,helper], [boundary,"enforceBilling(policy); server.registerTool(toolName, config, handler); registerAppTool(server, toolName, config, handler)"], [tool,wrapped],
    ["src/billing/stripe.ts",'fetch("https://api.stripe.com", {headers:env.STRIPE_SECRET_KEY})'],
    [hook,'const bytes=request.arrayBuffer(); verifyStripeSignature(bytes); if(event.livemode !== false) throw Error(); resolveBillingRoute(event); reconcileSubscription(event)'],
    ["src/db/billing-routing.ts","forRoutedTenant(bindings,scope,lookup)"],
    ["src/billing/reconcile.ts","forRoutedTenant(bindings,tenant,write)"],
    ["src/db/subscriptions.ts",'client.query("select plan from company_subscriptions where org_id=$1")'],
    ["src/billing/distribution.ts",'env.BILLING_DISTRIBUTION === "chatgpt_public"'],
  ])), []);
});
test("central registration disallows mixed raw calls and misclassified imports", () => {
  const errors = check(new Map([["src/queues/consumer.ts","processOrders()"],[boundary,"enforceBilling(policy); server.registerTool(toolName, config, handler); registerAppTool(server, toolName, config, handler)"], [tool,wrapped.replace('"import"', '"call"')],
    ["src/tools/create-order.ts",'server.registerTool("create_order",{},fn)']]));
  for (const rule of ["billing-policy","tool-registration","job-entitlement"]) assert.ok(errors.some(e => e.includes(rule)));
});
test("current contract and audit inventory cannot drift", () => {
  const files = sources();
  assert.deepEqual(check(files),[]);
  files.set("src/security/audit.ts",'export const AUDITED_TOOLS = []');
  assert.ok(check(files).some(e => e.includes("registration-inventory")));
});

test("original shell guards still reject forbidden Step 19 patterns", () => {
  const root = resolve(".");
  const dir = mkdtempSync(join(root,".architecture-fixture-"));
  try {
    const put = (path,data) => {
      mkdirSync(dirname(join(dir,path)),{recursive:true});
      writeFileSync(join(dir,path),data);
    };
    for (const path of ["scripts/check-architecture.sh","scripts/check-boundaries.mjs","package.json","ARCHITECTURE.md"])
      put(path,readFileSync(path));
    for (const [path,data] of sources()) put(path,data);
    put(tool, [
      'import {Client} from "pg"', 'client.query("BEGIN")', 'env.TENANT_SETTINGS.get("x")',
      'env.BETTER_AUTH_SECRET', 'env.REQUEST_STATE_SECRET', 'env.DATABASE_URL',
      'namespace.idFromName("x")', 'const config={inputSchema: z.object({companyId:z.string()})}',
    ].join(";\n"));
    const result = spawnSync("bash",["scripts/check-architecture.sh"],{cwd:dir,encoding:"utf8"});
    assert.equal(result.status,1,result.stderr);
    for (const rule of ["db-driver-import","tenant-transaction","tenant-kv-access","auth-secret-read",
      "confirmation-secret-read","owner-credential-read","durable-object-lookup","tool-tenant-input"])
      assert.ok(result.stdout.includes("[" + rule + "]"),rule);
  } finally {
    if (dirname(dir) === root && dir.startsWith(join(root,".architecture-fixture-")))
      rmSync(dir,{recursive:true,force:true});
  }
});
