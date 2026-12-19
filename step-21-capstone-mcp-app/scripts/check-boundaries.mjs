// Step 21 structural and security boundary checks. Parse source as data, never execute the Worker.
import { parse } from "@babel/parser";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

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

const name = (n) => n?.name ?? literal(n);
const member = (n) => ["MemberExpression", "OptionalMemberExpression"].includes(n?.type);
const call = (n) => ["CallExpression", "OptionalCallExpression"].includes(n?.type);
const method = (n) => (member(n) ? name(n.property) : name(n));

const unsafeSql = /\b(?:SECURITY\s+DEFINER|BYPASSRLS|CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW|(?:DISABLE|NO FORCE)\s+ROW LEVEL SECURITY)\b/i;
const sensitiveLog = /connectionString|database_url|postgres(?:ql)?:|bearer|authorization|accessToken|refreshToken|requestState|confirmationToken|clientSecret|signingSecret|BETTER_AUTH_SECRET|REQUEST_STATE_SECRET/i;
const forbiddenRemnants = /\b(?:STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|BILLING_ROUTE_SECRET|BILLING_DISTRIBUTION|HYPERDRIVE_ENTERPRISE|ORDER_IMPORTS_QUEUE|SALES_REPORT_WORKFLOW|GenerateSalesReportWorkflow|registerBilledTool|forRoutedTenant|CompanyUsage|normalizeCompanyRole|COMPANY_ROLES)\b/;
const forbiddenToolTenantFields = new Set(["orgId", "org_id", "tenantId", "tenant_id", "companyId", "company_id"]);
const durableObjectLookupMethods = new Set(["idFromName", "getByName", "newUniqueId"]);

export function sources(stepDir) {
  const files = new Map();
  const walk = (relDir) => {
    const absDir = join(stepDir, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".cloudflare") continue;
        walk(rel);
      } else if (/\.(?:ts|tsx|mts|sql)$/.test(entry.name)) {
        files.set(rel, readFileSync(join(stepDir, rel), "utf8"));
      }
    }
  };
  walk("src");
  walk("widgets");
  walk("migrations");
  const cfConfig = join(stepDir, "cloudflare.config.ts");
  if (existsSync(cfConfig)) {
    files.set("cloudflare.config.ts", readFileSync(cfConfig, "utf8"));
  }
  return files;
}

export function check(files) {
  const failures = new Set();

  for (const [file, source] of files) {
    const fail = (rule, node) =>
      failures.add(`[${rule}] ${file}:${node?.loc?.start.line ?? 1}`);

    if (file.endsWith(".sql")) {
      const stripped = source
        .replace(/RAISE\s+EXCEPTION\s+'[^\n']*'/gi, " ")
        .replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, " ");
      if (unsafeSql.test(stripped)) {
        fail("privileged-sql");
      }
      continue;
    }

    if (file === "src/widgets/bundles.generated.ts") continue;

    let program;
    try {
      program = parse(source, {
        sourceType: "module",
        plugins: ["typescript", "jsx"],
        attachComment: false,
      }).program;
    } catch {
      fail("unparseable-source");
      continue;
    }

    const isWidget = file.startsWith("widgets/") || file.startsWith("src/widgets/");
    const isDoHelper = file.startsWith("src/do/");
    const isDbModule = file.startsWith("src/db/");
    const isToolModule = file.startsWith("src/tools/");
    const isSecretOwner =
      file === "src/auth/auth.ts" ||
      file === "src/security/confirmations.ts" ||
      file === "src/index.ts" ||
      file === "src/server.ts" ||
      file === "cloudflare.config.ts";

    if (file === "src/events/delivery.ts" && !source.includes("projectEventForTenant")) {
      fail("unprojected-webhook-delivery");
    }

    for (const stmt of program.body) {
      if (stmt.type !== "ImportDeclaration") continue;
      const from = stmt.source.value;
      if (from === "pg" && !isDbModule) {
        fail("db-driver-import", stmt);
      }
      if (from === "stripe" || from.includes("billing/")) {
        fail("obsolete-billing-import", stmt);
      }
      if (/\.\.\/step-/.test(from)) {
        fail("cross-step-import", stmt);
      }
      if (from === "@modelcontextprotocol/sdk" || from.startsWith("@modelcontextprotocol/sdk/")) {
        fail("legacy-mcp-sdk", stmt);
      }
    }

    for (const [node] of nodes(program)) {
      if (node.type === "Identifier" && forbiddenRemnants.test(node.name)) {
        fail("obsolete-step20-symbol", node);
      }
      if (
        member(node) &&
        !isSecretOwner &&
        (name(node.property) === "BETTER_AUTH_SECRET" ||
          name(node.property) === "REQUEST_STATE_SECRET")
      ) {
        fail("secret-outside-boundary", node);
      }
      if (
        isWidget &&
        member(node) &&
        name(node.object) === "window" &&
        name(node.property) === "openai"
      ) {
        fail("client-specific-api", node);
      }
      if (call(node)) {
        const calleeName = method(node.callee);
        if (
          calleeName === "registerTool" &&
          !isToolModule &&
          !file.startsWith("src/events/")
        ) {
          fail("tool-registration-boundary", node);
        }
        if (
          durableObjectLookupMethods.has(calleeName) &&
          !isDoHelper
        ) {
          fail("durable-object-lookup", node);
        }
        if (
          (calleeName === "log" || calleeName === "error" || calleeName === "warn" || calleeName === "info" || calleeName === "setAttribute") &&
          node.arguments.some((arg) => {
            for (const [inner] of nodes(arg)) {
              const id = name(inner);
              if (id && sensitiveLog.test(id)) return true;
            }
            return false;
          })
        ) {
          fail("sensitive-log", node);
        }
      }
      if (
        isToolModule &&
        node.type === "ObjectProperty" &&
        name(node.key) === "inputSchema"
      ) {
        for (const [inner] of nodes(node.value)) {
          if (inner.type === "ObjectProperty") {
            const propName = name(inner.key);
            if (propName && forbiddenToolTenantFields.has(propName)) {
              fail("tool-tenant-input", inner);
            }
          }
        }
      }
    }
  }

  return [...failures];
}
