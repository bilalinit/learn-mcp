// Step 20 structural checks. Parse source as data, never execute the Worker.
import { parse } from "@babel/parser";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const usage = "src/do/company-usage-helpers.ts";
const registration = "src/billing/register.ts";
const adapter = "src/billing/stripe.ts";
const webhook = "src/billing/webhook.ts";
const routing = "src/db/billing-routing.ts";
const distribution = "src/billing/distribution.ts";
const legacyHelpers = ["src/do/company-events.ts", "src/do/user-state-helpers.ts"];
const appTools = new Set("view_draft get_import_status get_sales_insights get_sales_summary list_orders list_recent_events open_order_form get_report_status search_sales_policy generate_sales_report".split(" "));
// Freeze the inherited entry points independently of the evolving contract fixture.
const originalTools = new Set([...appTools, ...[
  "add_policy_document", "answer_business_question", "bulk_import_orders", "compare_designs",
  "create_order", "describe_schema", "add_to_draft", "clear_draft", "submit_draft", "find_products",
  "get_company_settings", "invite_member", "list_company_members", "list_my_companies", "remove_member",
  "start_sales_report", "approve_report", "update_company_playbook", "update_company_settings", "who_am_i",
]]);
const webhookSteps = ["arrayBuffer", "verifyStripeSignature", "resolveBillingRoute", "reconcileSubscription"];
const extensions = {
  "src/tasks/handlers.ts": ["tasks/get", "tasks/cancel", "tasks/update"],
  "src/events/handlers.ts": ["events/list", "events/poll", "events/subscribe", "events/unsubscribe"],
};
const dispatch = {
  sendBatch: ["src/tools/bulk-import-orders.ts"],
  send: ["src/events/outbox-publisher.ts"],
  sendEvent: ["src/tools/sales-report.ts", "src/tasks/handlers.ts"],
  create: ["src/tools/sales-report.ts"],
  startSalesReportForCaller: ["src/tools/sales-report.ts", "src/tasks/generate-sales-report.ts"],
};
const tables = {
  billing_plans: "src/db/billing-plans.ts",
  company_subscriptions: "src/db/subscriptions.ts",
  billing_checkout_sessions: "src/db/billing-checkout.ts",
  billing_routes: routing,
  billing_events: "src/db/billing-checkout.ts",
  billing_job_entitlements: "src/db/billing-jobs.ts",
};

function originalFile(name) {
  if (name === "generate_sales_report") return "src/tasks/generate-sales-report.ts";
  if (["start_sales_report","approve_report","get_report_status"].includes(name)) return "src/tools/sales-report.ts";
  if (["add_to_draft","view_draft","clear_draft","submit_draft"].includes(name)) return "src/tools/draft-orders.ts";
  return "src/tools/" + name.replaceAll("_", "-") + ".ts";
}

function* nodes(node, parent) {
  if (!node?.type || typeof node.type !== "string") return;
  yield [node, parent];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) yield* nodes(child, node);
    else if (value?.type) yield* nodes(value, node);
  }
}
function literal(n) {
  if (n?.type === "StringLiteral") return n.value;
  if (n?.type === "TemplateLiteral" && !n.expressions.length) return n.quasis[0].value.cooked;
  if (n?.type === "BinaryExpression" && n.operator === "+") {
    const a = literal(n.left), b = literal(n.right);
    if (a != null && b != null) return a + b;
  }
}
const name = n => n?.name ?? literal(n);
const member = n => ["MemberExpression","OptionalMemberExpression"].includes(n?.type);
const call = n => ["CallExpression","OptionalCallExpression"].includes(n?.type);
const method = n => member(n) ? name(n.property) : name(n);
const sensitive = /(?:[sr]k_(?:test|live)_|pk_live_|whsec_)[a-z0-9]{6,}|cs_live_|STRIPE_\w*LIVE|liveMode\s*[:=]\s*true/i;
const secret = /(?:^|_)STRIPE_(?:\w+_)*(?:SECRET|KEY|TOKEN|PASSWORD)\b/i;
const payment = /^(?:card_?(?:number|details|expiry|cvc|cvv)|cvc|cvv|exp_?(?:month|year)|payment_?(?:method|details)|pan)$/i;
const unsafeSql = /\b(?:SECURITY\s+DEFINER|BYPASSRLS|CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW|(?:DISABLE|NO FORCE)\s+ROW LEVEL SECURITY)\b/i;
const logging = /stripe|webhook|payload|rawBody|checkout|payment|cardNumber|connectionString|database_url|postgres(?:ql)?:|bearer|authorization|accessToken|refreshToken|requestState|confirmationToken|clientSecret|signingSecret/i;

export function check(files) {
  const failures = new Set(), registered = new Set(), audited = new Set(), inventory = new Set(), seen = new Set();
  const centralized = files.has(registration);
  for (const [file, source] of files) {
    // Never include matched text or parser diagnostics, which can contain secrets.
    const fail = (rule, node) => failures.add("[" + rule + "] " + file + ":" + (node?.loc?.start.line ?? 1));
    if (sensitive.test(source) || /STRIPE_\w*MODE["']?\s*[:=]\s*["']live["']/i.test(source)) fail("billing-key-or-live");
    if (file.endsWith(".sql")) {
      if (unsafeSql.test(source.replace(/RAISE\s+EXCEPTION\s+'[^\n']*'/gi, " ").replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, " "))) fail("privileged-sql");
      continue;
    }
    const browser = file.startsWith("widgets/") || file.startsWith("src/widgets/");
    if (browser && /BILLING_ROUTE_SECRET|STRIPE_\w*(?:SECRET|KEY|TOKEN)|(?:api|checkout|js)\.stripe\.com|whsec_|[sr]k_(?:live|test)_/i.test(source)) fail("browser-stripe");
    if (file === "src/widgets/bundles.generated.ts") continue;
    let program;
    try {
      program = parse(source, {sourceType:"module", plugins:["typescript", "jsx"], attachComment:false}).program;
    } catch { fail("unparseable-source"); continue; }
    const operations = new Set();
    const steps = [];
    let typedTenant = false, rejectsLive = false;
    const imports = new Map();
    for (const stmt of program.body) {
      if (stmt.type !== "ImportDeclaration") continue;
      for (const spec of stmt.specifiers) {
        imports.set(spec.local.name, {from:stmt.source.value, symbol:name(spec.imported)});
      }
    }
    const from = (id, pattern) => pattern.test(imports.get(id)?.from ?? "") && imports.get(id)?.symbol === id;
    const text = n => source.slice(n.start,n.end);
    const unique = (key,n) => {
      if (seen.has(key)) fail("duplicate-entry",n);
      seen.add(key);
    };
    for (const [n,p] of nodes(program)) {
      if (file === usage && n.type === "Identifier" && n.name === "tenant" &&
          n.typeAnnotation?.typeAnnotation?.typeName?.name === "TenantContext" &&
          from("TenantContext",/^\.\.\/auth\/tenant(?:\.ts)?$/)) typedTenant = true;
      if (file === webhook && n.type === "BinaryExpression" && n.operator === "!==" &&
          method(n.left) === "livemode" && n.right.value === false) rejectsLive = true;
      if (n.type === "VariableDeclarator") {
        const value = n.init?.type === "TSAsExpression" ? n.init.expression : n.init;
        if (file === "src/security/audit.ts" && name(n.id) === "AUDITED_TOOLS")
          for (const item of value?.elements ?? []) audited.add(literal(item));
        if (file === "test/fixtures/step-20-contract.ts" && name(n.id) === "expectedTools")
          for (const prop of value?.properties ?? []) inventory.add(name(prop.key));
      }

      // Inspect identifiers, literal keys, template parts and constant concatenations.
      const token = name(n) ?? (n.type === "TemplateElement" ? n.value.cooked : "");
      if (typeof token === "string" && token) {
        if (sensitive.test(token) || (file === adapter && token === "live")) fail("billing-key-or-live",n);
        if (/^STRIPE_.*(?:MODE|LIVE)$/.test(token) && file !== adapter) fail("billing-key-or-live",n);
        if (secret.test(token) && (file !== adapter || /^(?:VITE_|PUBLIC_)/i.test(token))) fail("stripe-secret",n);
        if ((/^(?:stripe(?:\/.*)?|@stripe\/.*)$|(?:api|checkout|js)\.stripe\.com/i.test(token) && n.type !== "Identifier") && file !== adapter) fail("stripe-api",n);
        if (/^(?:STEP20_(?:TEST_BRANCH_OWNER_URL|NEW_CONNECTOR_PASSWORD)|(?:\w+_)?DATABASE_URL|(?:\w+_)?CONNECTOR_ROLE_PASSWORD)$/.test(token) && file !== "src/db/client.ts") fail("owner-credential",n);
        if (payment.test(token) && (browser || file.startsWith("src/"))) fail("card-input",n);
        if (/^org:/.test(token) && file !== "src/auth/tenant.ts") fail("tenant-name",n);
        if (token === "COMPANY_USAGE" && file !== usage && !(file === "cloudflare.config.ts" && p?.type === "ObjectProperty" && p.key === n)) fail("usage-binding",n);
        if (token === "BILLING_ROUTE_SECRET" && file !== routing) fail("webhook-routing",n);
        if (/^(?:BILLING_DISTRIBUTION|chatgpt_public)$/.test(token) && ![distribution,"cloudflare.config.ts"].includes(file)) fail("distribution",n);
        if (/stripe-signature|\/(?:stripe\/webhook|webhooks\/stripe)|constructEvent(?:Async)?$|verifyStripeSignature/i.test(token) && ![webhook,adapter].includes(file)) fail("stripe-webhook",n);
        if (/billing-routing(?:\.[jt]s)?$/.test(token) && ![webhook,"src/billing/checkout.ts"].includes(file)) fail("webhook-routing",n);
        if (/\/billing\/stripe(?:\.[jt]s)?$|^\.\/stripe(?:\.[jt]s)?$/.test(token) && ![webhook,"src/billing/checkout.ts","src/billing/reconcile.ts"].includes(file)) fail("stripe-adapter",n);
        if (/^(?:pg|postgres|@neondatabase\/serverless)$/.test(token) && !file.startsWith("src/db/")) fail("db-driver-import",n);
        if (/app\.tenant_id/i.test(token) && !["src/db/client.ts","src/db/seed.ts"].includes(file)) fail("tenant-context",n);
        if (unsafeSql.test(token)) fail("privileged-sql",n);
        for (const [table,owner] of Object.entries(tables))
          if (token.toLowerCase().includes(table) && file !== owner) fail("billing-table",n);
      }

      // Reject escapes through aliases before validating calls.
      if (file === usage && token === "COMPANY_USAGE" && (!member(p) || p.property !== n))
        fail("usage-binding",n);
      if (file === usage && member(n) && method(n) === "COMPANY_USAGE" &&
          (!member(p) || p.object !== n || method(p) !== "getByName")) fail("usage-binding",n);
      if (member(n) && n.computed && literal(n.property) == null && ["server","env","console","namespace"].includes(name(n.object))) fail("dynamic-boundary",n);
      if (["registerAppTool","registerBilledTool"].includes(token) && n.type === "Identifier" &&
          p?.type !== "ImportSpecifier" && !(call(p) && p.callee === n) &&
          p?.type !== "FunctionDeclaration") fail("boundary-alias",n);
      if (["resolveBillingRoute","lookupCheckoutCompany"].includes(token) && ![routing,webhook].includes(file))
        fail("webhook-routing",n);
      if ([webhook,routing,"src/billing/reconcile.ts"].includes(file) && token === "metadata") fail("webhook-metadata",n);
      if (file === webhook && member(n) && ["json","text","formData"].includes(method(n))) fail("webhook-raw-body",n);
      if (n.type === "ObjectProperty" && name(n.key) === "inputSchema" &&
          /\b(?:org(?:anization)?|tenant|company|user)_?ids?\b/i.test(text(n.value))) fail("tool-tenant-input",n);
      if (/^src\/(?:tools|tasks|billing)\//.test(file) && member(n) && /^(?:org|company|tenant|user)_?id$/i.test(method(n)) &&
          /^(?:args|input|params|metadata|arguments|body)$/.test(name(n.object))) fail("untrusted-tenant",n);
      if (n.type === "ImportSpecifier" && ["registerAppTool","registerTool","registerBilledTool","tenantObjectName"].includes(name(n.imported)) &&
          name(n.imported) !== name(n.local)) fail("boundary-alias",n);
      if (n.type === "ObjectProperty" && p?.type === "ObjectPattern" &&
          /^(?:registerTool|registerAppTool|setRequestHandler|idFromName|getByName|newUniqueId|idFromString)$/.test(name(n.key))) fail("boundary-alias",n);
      if (member(n) && /^(?:registerTool|registerAppTool|setRequestHandler|idFromName|getByName|newUniqueId|idFromString)$/.test(method(n)) &&
          (!call(p) || p.callee !== n)) fail("boundary-alias",n);
      if (n.type === "NewExpression" && method(n.callee) === "McpServer" && file !== "src/server.ts") fail("mcp-server",n);
      if (!call(n)) continue;
      const op = method(n.callee), args = n.arguments;
      operations.add(op);
      if (file === webhook && webhookSteps.includes(op)) steps.push(op);
      // MCP Apps updates in this application attach scope challenges only.
      if (op === "update" && /^src\/(?:tools|tasks)\//.test(file) &&
          (args[0]?.type !== "ObjectExpression" || args[0].properties.some(field => name(field.key) !== "scopeChallenge")))
        fail("tool-update",n);
      if (["withPgClient","withHyperdriveClient","forTenantOnClient","forTenant","resolveDatabaseUrl"].includes(op) &&
          (file.startsWith("src/billing/") || Object.values(tables).includes(file) || file === routing))
        fail("billing-transaction",n);
      if (op === "query" && file.startsWith("src/billing/")) fail("billing-query",n);
      if (op === "createMcpHandler" && file !== "src/server.ts") fail("mcp-server",n);
      if (["idFromName","getByName","idFromString","newUniqueId","getExisting"].includes(op)) {
        const key = args[0];
        const validUsage = file === usage && op === "getByName" && args.length === 1 &&
          method(n.callee.object) === "COMPANY_USAGE" && call(key) && name(key.callee) === "tenantObjectName" &&
          from("tenantObjectName",/^\.\.\/auth\/tenant(?:\.ts)?$/) &&
          key.arguments.length === 2 && name(key.arguments[0]) === "tenant" && literal(key.arguments[1]) === "company";
        if (!validUsage && !(legacyHelpers.includes(file) && op === "idFromName")) fail("durable-object-lookup",n);
        unique(file + ":lookup",n);
      }
      if (op === "tenantObjectName" && ![usage,...legacyHelpers].includes(file)) fail("tenant-identity",n);

      // Once the shared registrar exists, no legacy registration is permitted.
      if (["registerAppTool","registerTool","tool","registerBilledTool"].includes(op)) {
        const app = op === "registerAppTool", wrapped = op === "registerBilledTool";
        const id = literal(args[app || wrapped ? 1 : 0]);
        if (file === registration && !wrapped && op !== "tool") {
          if (id || name(args[app ? 1 : 0]) !== "toolName") fail("tool-registration",n);
          unique(op,n);
          continue;
        }
        if (wrapped) {
          const required = ["generate_sales_report","start_sales_report"].includes(id) ? "report" :
            id === "bulk_import_orders" ? "import" : ["get_my_plan","upgrade_plan"].includes(id) ? "recovery" : "call";
          if (literal(args[2]) !== required || !centralized || !from(op,/^\.\.\/billing\/register(?:\.ts)?$/) ||
              !/^src\/(?:tools|tasks)\//.test(file)) fail("billing-policy",n);
        } else if (centralized || !originalTools.has(id) || file !== originalFile(id) || app !== appTools.has(id) ||
                   (app ? !from(op,/^@modelcontextprotocol\/ext-apps\/server$/) : op !== "registerTool" || name(n.callee.object) !== "server")) {
          fail("tool-registration",n);
        }
        if (!id || registered.has(id)) fail("tool-registration",n);
        registered.add(id);
      }
      if (op === "setRequestHandler" || op === "setNotificationHandler" || op === "registerRequestHandler") {
        const route = literal(args[0]);
        if (!extensions[file]?.includes(route) && file !== registration) fail("extension-handler",n);
        if (!route || route.startsWith("tools/")) fail("extension-handler",n);
        unique("extension:" + route,n);
      }
      if (op === "attach") {
        if (file !== "src/skills/extension.ts") fail("extension-handler",n);
        unique("skills-extension",n);
      }
      if (Object.hasOwn(dispatch,op) && !(op === "create" && name(n.callee.object) === "Object")) {
        if (!dispatch[op].includes(file)) fail("work-dispatch",n);
        unique(file + ":" + op,n);
      }

      // Permit existing constant diagnostics and the exact inherited widget render diagnostic.
      if (["log","warn","error","debug","info","trace","setAttribute","addEvent","captureException","logTenantError","logOperationError"].includes(op)) {
        const sink = name(n.callee.object);
        const direct = ["console","logger","log","span"].includes(sink) || /^(?:setAttribute|captureException)$/.test(op);
        if ((direct && (file.startsWith("src/billing/") || file.includes("/billing-") || file === usage)) ||
            ((direct || /^(?:logTenantError|logOperationError|captureException)$/.test(op)) &&
             args.some(a => logging.test(text(a)) && !/^Skipping (order\.created|sales\.threshold_reached) outbox row: payload failed validation\.$/.test(literal(a) ?? ""))) ||
            (sink === "console" && file !== "src/security/audit.ts" && file !== "src/db/redact.ts" &&
             args.some(a => literal(a) == null) && !(file === "widgets/src/shared/ErrorBoundary.tsx" && text(n) === 'console.error(`[${this.props.widgetName}] Render error:`, error, info.componentStack)'))) fail("sensitive-log",n);
      }
    }
    // Required seams are syntactic checks. Ordering, identity and rollback need integration tests.
    if (centralized && ["src/queues/consumer.ts","src/workflows/sales-report.ts","src/tasks/handlers.ts","src/tools/sales-report.ts"].includes(file) &&
        !operations.has("verifyJobEntitlement")) fail("job-entitlement");
    if (file === webhook && !rejectsLive) fail("webhook-mode");
    if (file === webhook && steps.join(",") !== webhookSteps.join(","))
      fail("webhook-sequence");
    if ([routing,"src/billing/reconcile.ts"].includes(file) && !operations.has("forRoutedTenant")) fail("billing-transaction");
    if (file === usage && (!typedTenant || !operations.has("getByName"))) fail("durable-object-lookup");
    if (file === registration && (!operations.has("enforceBilling") || !operations.has("registerTool") || !operations.has("registerAppTool"))) fail("billing-policy");
  }
  if (files.has("src/server.ts")) {
    const same = set => registered.size === set.size && [...set].every(key => registered.has(key));
    if (!same(inventory) || !same(audited) || (!centralized && !same(originalTools)))
      failures.add("[registration-inventory] Tool registrations, audit list and independent contract must agree.");
  }
  return [...failures];
}

export function sources() {
  const files = new Map();
  const add = file => files.set(file,readFileSync(file,"utf8"));
  function walk(dir) {
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      const file = join(dir,entry.name).replaceAll("\\","/");
      if (entry.isSymbolicLink()) throw Error("Unexpected link in architecture inputs");
      if (entry.isDirectory()) walk(file);
      else if (/\.[cm]?[jt]sx?$/.test(file) || /\.sql$/i.test(file)) add(file);
    }
  }
  for (const dir of ["src","widgets/src","db/migrations","migrations"]) walk(dir);
  add("cloudflare.config.ts");
  add("test/fixtures/step-20-contract.ts");
  return files;
}

if (import.meta.main) {
  const problems = check(sources());
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}